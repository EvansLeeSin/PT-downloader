"""Site registry: pick the adapter for a site name or a prefixed resource ID."""

import re
from typing import Protocol
from urllib.parse import parse_qs, urlsplit

from app.clients.mteam import RESOURCE_ID, MTeamClient
from app.clients.mteam import parse_resource_id as parse_mteam_id
from app.clients.pttime import PTTimeClient
from app.errors import AppError
from app.models import SearchMode, SearchResult, Settings, Site, Torrent

SITE_NAMES: dict[str, str] = {"mteam": "M-Team", "pttime": "PTTime"}


class SiteClient(Protocol):
    def test(self) -> dict: ...

    def search(
        self,
        keyword: str,
        page: int,
        page_size: int,
        categories: list[str],
        free_only: bool,
        mode: SearchMode = "normal",
    ) -> SearchResult: ...

    def lookup(self, torrent_id: str, page: int, page_size: int) -> SearchResult: ...

    def detail(self, resource_id: str) -> Torrent: ...

    def download(self, resource_id: str) -> bytes: ...


def site_client(site: str, settings: Settings) -> SiteClient:
    if site == "mteam":
        return MTeamClient(settings)
    if site == "pttime":
        return PTTimeClient(settings)
    raise AppError("SITE_NOT_FOUND", "未知站点", 404)


def site_of(resource_id: str) -> str:
    return resource_id.split(":", 1)[0]


def site_configured(site: str, settings: Settings) -> bool:
    """Whether the credentials needed to *download* from a site are present."""
    if site == "mteam":
        return bool(settings.site_api_key)
    if site == "pttime":
        return bool(settings.pttime_passkey)
    return False


def parse_resource_id(keyword: str, site: Site = "mteam") -> tuple[Site, str] | None:
    """Recognize an explicit resource ID typed into the search box.

    ``mteam:123`` / ``pttime:123`` name their site; ``#123`` uses the selected site;
    an M-Team ``/detail/123`` or PTTime ``details.php?id=123`` link names its site.
    A bare number stays a keyword: titles such as "1917" or "2012" are numbers too.
    """
    value = keyword.strip()
    match = re.fullmatch(r"pttime:\s*(" + RESOURCE_ID + ")", value, re.IGNORECASE)
    if match:
        return "pttime", match.group(1)
    if re.fullmatch(r"#\s*" + RESOURCE_ID, value):
        return site, value.lstrip("#").strip()
    if re.match(r"https?://", value, re.IGNORECASE):
        try:
            parts = urlsplit(value)
        except ValueError:
            return None
        if parts.hostname and re.fullmatch(r"/details\.php", parts.path):
            ids = parse_qs(parts.query).get("id")
            if ids and re.fullmatch(RESOURCE_ID, ids[0]):
                return "pttime", ids[0]
    torrent_id = parse_mteam_id(value)
    return ("mteam", torrent_id) if torrent_id else None
