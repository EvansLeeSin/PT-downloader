"""PTTime (NexusPHP) adapter.

PTTime has no JSON API: search and detail pages are scraped with the user's
browser cookie, while the .torrent itself is fetched with the passkey only
(``download.php?id=…&passkey=…``), so the cookie never travels with downloads.
Selectors were taken from the live site's HTML (see tests/fixtures/pttime).
"""

import hmac
import re
import time
from datetime import UTC, datetime
from urllib.parse import parse_qs, urlsplit

import httpx

from app.clients.html import Node, parse
from app.clients.mteam import MAX_TORRENT_BYTES, number, parse_time
from app.errors import AppError
from app.models import Promotion, SearchMode, SearchResult, Settings, Torrent

SITE_PAGE_SIZE = 50
MAX_PAGE_BYTES = 8 * 1024 * 1024
DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; pt-downloader/0.1)"
RESOURCE_ID = re.compile(r"[1-9][0-9]{0,19}")
CATEGORY_ID = re.compile(r"[1-9][0-9]{0,5}")
# font.promotion.<class> → (download factor, upload factor)
PROMOTIONS = {
    "free": (0.0, 1.0),
    "twoup": (1.0, 2.0),
    "twoupfree": (0.0, 2.0),
    "halfdown": (0.5, 1.0),
    "twouphalfdown": (0.5, 2.0),
    "thirtypercent": (0.3, 1.0),
    "zeroupzerodown": (0.0, 0.0),
}
UNITS = {"B": 0, "KB": 1, "MB": 2, "GB": 3, "TB": 4, "PB": 5}


def parse_size(text: str) -> int:
    match = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*([KMGTP]?)i?B", text.replace(",", ""), re.I)
    if not match:
        return 0
    return int(float(match.group(1)) * 1024 ** UNITS[match.group(2).upper() + "B"])


def site_promotion(classes: list[str] | None, expires_text: str | None) -> Promotion:
    """Promotion from a font.promotion class and its optional end time."""
    kind = next((name for name in classes or [] if name in PROMOTIONS), None)
    download, upload = PROMOTIONS[kind] if kind else (1.0, 1.0)
    expires = parse_time(expires_text) if expires_text else None
    # An expired or unparseable end time must never be advertised as a discount.
    if kind and (
        (expires_text and not expires) or (expires and datetime.fromisoformat(expires) <= _now())
    ):
        return Promotion(type="unknown", expires_at=expires)
    return Promotion(
        type="free" if download == 0 else "discount" if download < 1 else "normal",
        download_factor=download,
        upload_factor=upload,
        expires_at=expires if kind else None,
    )


def _now():
    return datetime.now(UTC)


def _clean(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("\xa0", " ")).strip()


def _query_value(href: str, key: str) -> str | None:
    values = parse_qs(urlsplit(href).query).get(key)
    return values[0] if values else None


class PTTimeClient:
    def __init__(self, settings: Settings):
        self.config = settings
        self.base = settings.pttime_url

    # ---- transport -------------------------------------------------------

    def _page(self, path: str, params=None) -> Node:
        if not self.config.pttime_cookie:
            raise AppError("SITE_NOT_CONFIGURED", "尚未配置 PTTime Cookie", 409)
        headers = {
            "Cookie": self.config.pttime_cookie,
            "User-Agent": self.config.pttime_user_agent or DEFAULT_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml",
            "Referer": self.base + "/",
        }
        try:
            with httpx.Client(
                timeout=httpx.Timeout(20, connect=5), follow_redirects=False, trust_env=False
            ) as client:
                response = client.get(self.base + path, params=params, headers=headers)
                if response.is_redirect or response.status_code in (401, 403):
                    # NexusPHP sends logged-out visitors to login.php.
                    raise AppError(
                        "SITE_AUTH_FAILED",
                        "PTTime Cookie 无效或已过期，请重新复制浏览器 Cookie",
                        502,
                    )
                if response.status_code == 429:
                    raise AppError("SITE_RATE_LIMITED", "PTTime 请求限流，请稍后重试", 429)
                if response.status_code != 200:
                    raise AppError("SITE_HTTP_ERROR", "PTTime 返回非成功状态", 502)
                if len(response.content) > MAX_PAGE_BYTES:
                    raise AppError("SITE_INVALID_RESPONSE", "PTTime 响应过大", 502)
                markup = response.text
        except httpx.HTTPError as exc:
            raise AppError("SITE_UNREACHABLE", "PTTime 连接失败", 502) from exc
        root = parse(markup)
        if not root.find("a", where=lambda a: "logout.php" in a.get("href")):
            raise AppError(
                "SITE_AUTH_FAILED", "PTTime 未处于登录状态，请重新复制浏览器 Cookie", 502
            )
        return root

    # ---- parsing ---------------------------------------------------------

    def _rows(self, root: Node) -> list[Torrent] | None:
        table = root.find("table", where=lambda t: t.get("id") == "torrenttable")
        if table is None:
            return None
        header = next((row for row in table.find_all("tr") if row.find("td", "colhead")), None)
        columns = {}
        if header:
            for index, cell in enumerate(header.elements()):
                image = cell.find("img")
                if image is not None:
                    columns[image.get("class")] = index
        items = []
        for row in table.find_all("tr", where=lambda tr: "data" in tr.attrs):
            items.append(self._row(row, columns))
        return items

    def _row(self, row: Node, columns: dict[str, int]) -> Torrent:
        torrent_id = row.get("data")
        if not RESOURCE_ID.fullmatch(torrent_id):
            raise AppError("SITE_INVALID_RESPONSE", "PTTime 返回了无效资源 ID", 502)
        cells = [cell for cell in row.elements() if cell.tag == "td"]

        def cell(name: str) -> Node | None:
            index = columns.get(name)
            return cells[index] if index is not None and index < len(cells) else None

        link = row.find("a", "torrentname_title")
        title = (link.get("title") or link.text()) if link is not None else ""
        name_cell = link.parent if link else None
        description = ""
        promo_classes, promo_end = None, None
        labels = []
        if name_cell is not None:
            subtitle = name_cell.find("font", where=lambda f: "title" in f.attrs)
            description = subtitle.get("title") if subtitle else ""
            promo = name_cell.find("font", "promotion")
            if promo is not None:
                promo_classes = promo.classes
                end = promo.next_element()
                if end is not None and end.tag == "span" and end.get("title"):
                    promo_end = end.get("title")
            for tag in name_cell.find_all("span", "tags"):
                # Bare span.tags carry actor names on 9kg; keep only typed labels.
                if len(tag.classes) > 1 and _clean(tag.text()):
                    labels.append(_clean(tag.text()))
        category_link = cells[0].find("a") if cells else None
        category = _query_value(category_link.get("href"), "cat") if category_link else None
        published = cell("time")
        published_span = published.find("span") if published is not None else None
        size, seeders, leechers = cell("size"), cell("seeders"), cell("leechers")
        return Torrent(
            id="pttime:" + torrent_id,
            title=_clean(title),
            description=_clean(description),
            size_bytes=parse_size(size.text(" ")) if size is not None else 0,
            seeders=number(_clean(seeders.text())) if seeders is not None else 0,
            leechers=number(_clean(leechers.text())) if leechers is not None else 0,
            published_at=parse_time(published_span.get("title")) if published_span else None,
            category=category if category and CATEGORY_ID.fullmatch(category) else None,
            labels=labels,
            detail_url=f"{self.base}/details.php?id={torrent_id}",
            promotion=site_promotion(promo_classes, promo_end),
        )

    @staticmethod
    def _total(root: Node, page: int, count: int) -> tuple[int | None, bool]:
        """Total and has_more from the "1 - 50 | 51 - 100 | … | 1801 - 1832" pager."""
        for pager in root.find_all("p"):
            if not pager.find("a", where=lambda a: "page=" in a.get("href")):
                continue
            ranges = re.findall(r"(\d+)\s*-\s*(\d+)", pager.text())
            if ranges:
                total = max(int(end) for _, end in ranges)
                return total, total > page * SITE_PAGE_SIZE
        return (count if page == 1 else None), False

    # ---- public API ------------------------------------------------------

    def test(self):
        if not self.config.pttime_passkey:
            raise AppError("SITE_NOT_CONFIGURED", "尚未配置 PTTime passkey", 409)
        root = self._page("/torrents.php")
        user = root.find("a", where=lambda a: any(c.endswith("_Name") for c in a.classes))
        link = root.find("a", where=lambda a: "download.php?" in a.get("href"))
        if link is not None:
            actual = _query_value(link.get("href"), "passkey") or ""
            if not hmac.compare_digest(actual.lower(), self.config.pttime_passkey.lower()):
                raise AppError(
                    "SITE_PASSKEY_MISMATCH",
                    "PTTime passkey 与当前登录账号不一致，下载将失败；请在控制面板核对",
                    502,
                )
        return {
            "connected": True,
            "username": _clean(user.text()) if user is not None else "",
            "passkey_verified": link is not None,
        }

    def search(
        self,
        keyword: str,
        page: int,
        page_size: int,
        categories: list[str],
        free_only: bool,
        mode: SearchMode = "normal",
    ) -> SearchResult:
        imdb = re.fullmatch(r"tt[0-9]{5,10}", keyword)
        params: dict[str, str | int] = {
            "search": keyword,
            # 3 = 简介&目录 (carries the IMDb link); 1 = 标题&副标题.
            "search_area": 3 if imdb else 1,
            "incldead": 1,
            "spstate": 2 if free_only else 0,
            "page": page - 1,
        }
        for category in categories:
            if not CATEGORY_ID.fullmatch(category):
                raise AppError("INVALID_CATEGORY", "PTTime 分类 ID 必须是数字", 422)
            params["cat" + category] = 1
        root = self._page("/adults.php" if mode == "adult" else "/torrents.php", params)
        items = self._rows(root)
        if items is None:
            if "结果为0" in root.text() or "没有种子" in root.text():
                items = []
            else:
                raise AppError("SITE_INVALID_RESPONSE", "PTTime 搜索页结构不符合预期", 502)
        total, has_more = self._total(root, page, len(items))
        return SearchResult(
            items=items, page=page, page_size=SITE_PAGE_SIZE, has_more=has_more, total=total
        )

    def detail(self, resource_id: str) -> Torrent:
        torrent_id = resource_id.split(":", 1)[1]
        root = self._page("/details.php", {"id": torrent_id, "hit": 1})
        heading = root.find("h1", where=lambda h: h.get("id") == "top")
        if heading is None:
            if "没有该ID的种子" in root.text():
                raise AppError("TORRENT_NOT_FOUND", f"PTTime 不存在资源 ID {torrent_id}", 404)
            raise AppError("SITE_INVALID_RESPONSE", "PTTime 资源详情格式不符合预期", 502)
        title = next((c for c in heading.children if isinstance(c, str) and c.strip()), "")
        promo = heading.find("font", where=lambda f: any(c in PROMOTIONS for c in f.classes))
        promo_end = promo.find("span") if promo is not None else None
        fields = {}
        for head in root.find_all("td", "rowhead"):
            value = head.next_element()
            if value is not None:
                fields[_clean(head.text())] = value
        info = fields.get("基本信息")
        info_text = _clean(info.text()) if info is not None else ""
        size = re.search(r"大小[：:]\s*([0-9.,]+\s*[KMGTP]?i?B)", info_text, re.I)
        published = info.find("span", where=lambda s: "title" in s.attrs) if info else None
        peers = root.find("div", where=lambda d: d.get("id") == "peercount")
        peer_text = _clean(peers.text()) if peers is not None else ""
        seeders = re.search(r"(\d+)\s*个做种者", peer_text)
        leechers = re.search(r"(\d+)\s*个下载者", peer_text)
        subtitle = fields.get("副标题")
        return Torrent(
            id="pttime:" + torrent_id,
            title=_clean(title),
            description=_clean(subtitle.text()) if subtitle is not None else "",
            size_bytes=parse_size(size.group(1)) if size else 0,
            seeders=int(seeders.group(1)) if seeders else 0,
            leechers=int(leechers.group(1)) if leechers else 0,
            published_at=parse_time(published.get("title")) if published else None,
            category=None,
            labels=[],
            detail_url=f"{self.base}/details.php?id={torrent_id}",
            promotion=site_promotion(
                promo.classes if promo is not None else None,
                promo_end.get("title") if promo_end is not None else None,
            ),
        )

    def lookup(self, torrent_id: str, page: int, page_size: int) -> SearchResult:
        """Search-shaped result for an explicit resource ID (filters do not apply)."""
        try:
            item = self.detail("pttime:" + torrent_id)
        except AppError as exc:
            if exc.code not in ("TORRENT_NOT_FOUND", "SITE_INVALID_RESPONSE"):
                raise
            raise AppError(
                "TORRENT_LOOKUP_FAILED",
                f"未找到资源 ID {torrent_id}：可能不存在、已删除或无权限查看",
                404,
            ) from exc
        return SearchResult(
            items=[item] if page == 1 else [],
            page=page,
            page_size=page_size,
            has_more=False,
            total=1,
        )

    def download(self, resource_id: str) -> bytes:
        if not self.config.pttime_passkey:
            raise AppError("SITE_NOT_CONFIGURED", "尚未配置 PTTime passkey", 409)
        torrent_id = resource_id.split(":", 1)[1]
        deadline = time.monotonic() + 60
        try:
            # Passkey-only download: no cookie, no redirects (a redirect means an error page).
            with httpx.Client(
                timeout=httpx.Timeout(20, connect=5), follow_redirects=False, trust_env=False
            ) as client:
                with client.stream(
                    "GET",
                    self.base + "/download.php",
                    params={"id": torrent_id, "passkey": self.config.pttime_passkey},
                    headers={
                        "User-Agent": self.config.pttime_user_agent or DEFAULT_USER_AGENT,
                        "Accept": "application/x-bittorrent",
                    },
                ) as response:
                    if response.status_code in (401, 403):
                        raise AppError(
                            "SITE_AUTH_FAILED", "PTTime 拒绝下载：passkey 无效或无下载权限", 502
                        )
                    if response.status_code != 200:
                        raise AppError(
                            "TORRENT_FETCH_FAILED", "种子下载失败，请重新获取资源或稍后重试", 502
                        )
                    data = bytearray()
                    for chunk in response.iter_bytes(chunk_size=65536):
                        data.extend(chunk)
                        if len(data) > MAX_TORRENT_BYTES or time.monotonic() > deadline:
                            raise AppError(
                                "TORRENT_FETCH_FAILED", "种子文件超过大小或下载时限", 502
                            )
        except httpx.HTTPError as exc:
            # Never surface the exception text: the URL carries the passkey.
            raise AppError("TORRENT_FETCH_FAILED", "获取种子文件失败；未提交到下载器", 502) from exc
        if not data.startswith(b"d"):
            raise AppError("TORRENT_FETCH_FAILED", "PTTime 未返回有效种子文件", 502)
        return bytes(data)
