import json
import logging
import threading
import time

from app.clients.qbittorrent import QbClient
from app.clients.sites import parse_resource_id, site_client, site_of
from app.errors import AppError
from app.models import SearchMode, SearchResult, Site
from app.store import Store, token_digest
from app.torrent import identify_torrent

logger = logging.getLogger(__name__)


class SearchService:
    def __init__(self, store: Store):
        self.store = store
        self.lock = threading.Lock()
        self.cache: dict[tuple, tuple[float, SearchResult]] = {}
        self.last_call = 0.0

    def search(
        self,
        keyword,
        page,
        page_size,
        categories,
        free_only,
        mode: SearchMode = "normal",
        site: Site = "mteam",
    ):
        config = self.store.settings()
        explicit = parse_resource_id(keyword, site)
        torrent_id = None
        if explicit:
            # Explicit ID lookup: filters/mode do not apply, so normalize the cache key.
            # A pasted link or prefixed ID names its own site.
            site, torrent_id = explicit
            keyword, categories, free_only, mode = "id:" + torrent_id, [], False, "normal"
        key = (
            token_digest(config.model_dump_json()),
            site,
            keyword,
            page,
            page_size,
            tuple(categories),
            free_only,
            mode,
        )
        with self.lock:
            now = time.monotonic()
            self.cache = {key: value for key, value in self.cache.items() if now - value[0] < 20}
            if key in self.cache:
                return self.cache[key][1].model_copy(deep=True)
            if now - self.last_call < 1:
                raise AppError("SEARCH_RATE_LIMITED", "搜索过于频繁，请至少间隔 1 秒", 429)
            self.last_call = now
            client = site_client(site, config)
            if torrent_id:
                result = client.lookup(torrent_id, page, page_size)
            else:
                result = client.search(keyword, page, page_size, categories, free_only, mode)
            if len(self.cache) >= 100:
                self.cache.pop(next(iter(self.cache)))
            self.cache[key] = (time.monotonic(), result)
            return result


class DownloadWorker:
    def __init__(self, store: Store):
        self.store = store
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self.run, name="download-worker", daemon=True)

    def start(self):
        self.store.recover_jobs()
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        self.thread.join()

    def run(self):
        while not self.stop_event.is_set():
            try:
                if not self.run_once():
                    self.stop_event.wait(0.5)
            except Exception:
                # Deliberately do not log external exception strings/tracebacks:
                # requests exceptions can embed signed URLs and credentials.
                logger.error("下载队列内部错误，稍后继续处理")
                self.stop_event.wait(2)

    def run_once(self):
        job = self.store.claim_job()
        if not job:
            return False
        client = None
        submission_started = False
        try:
            config = self.store.settings()
            content = site_client(site_of(job["torrent_id"]), config).download(job["torrent_id"])
            identity = identify_torrent(content)
            hashes = set(identity.hashes)
            self.store.update_job(job["id"], expected_hashes=json.dumps(sorted(hashes)))
            client = QbClient(config)
            client.connect()
            existing = client.find(hashes)
            if existing:
                self._confirmed(job, existing, already_exists=True)
                return True
            # Persist hash identity before crossing the side-effect boundary.
            submission_started = True
            try:
                client.add(content, job["save_path"], bool(job["start_paused"]))
            except Exception:
                # A lost response is not proof of failure. Query before deciding.
                pass
            for attempt in range(5):
                try:
                    found = client.find(hashes)
                except AppError:
                    found = None
                if found:
                    self._confirmed(job, found, already_exists=False)
                    return True
                if attempt < 4:
                    self.stop_event.wait(1)
            self.store.update_job(
                job["id"],
                submission_status="uncertain",
                error_code="SUBMISSION_UNCONFIRMED",
                message="已尝试提交但未能确认任务；请核对 qBittorrent，不会自动重新添加",
            )
        except AppError as exc:
            self.store.update_job(
                job["id"],
                submission_status="uncertain" if submission_started else "failed",
                error_code=exc.code,
                message=exc.message,
            )
        except Exception:
            self.store.update_job(
                job["id"],
                submission_status="uncertain" if submission_started else "failed",
                error_code="INTERNAL_ERROR",
                message="处理异常，请核对提交记录与下载器",
            )
        finally:
            if client:
                client.close()
        return True

    def _confirmed(self, job, torrent, already_exists: bool):
        actual = str(torrent.get("save_path") or "") or None
        message = (
            "下载器已有相同任务，未修改目录或启停状态"
            if already_exists
            else "已确认添加到 qBittorrent"
        )
        if actual and actual.rstrip("/") != job["save_path"].rstrip("/"):
            message += "；实际保存目录与请求目录不同，请检查下载器设置"
        self.store.update_job(
            job["id"],
            submission_status="exists" if already_exists else "added",
            info_hash=str(torrent["hash"]),
            actual_save_path=actual,
            error_code=None,
            message=message,
        )


# qBittorrent reports 8640000 (100 days) when the ETA is unknown/infinite.
QB_ETA_INFINITE = 8640000


def download_eta(torrent: dict) -> int | None:
    """Remaining seconds while actively downloading; None when unknown or not applicable."""
    eta = torrent.get("eta")
    if isinstance(eta, bool) or not isinstance(eta, (int, float)):
        return None
    if not 0 <= eta < QB_ETA_INFINITE:
        return None
    progress = torrent.get("progress")
    if isinstance(progress, (int, float)) and progress >= 1:
        return None
    state = str(torrent.get("state") or "")
    # Paused, seeding, checking or errored torrents have no meaningful completion time.
    if (
        state.endswith("UP")
        or state.startswith(("paused", "stopped", "checking"))
        or state
        in (
            "error",
            "missingFiles",
            "moving",
        )
    ):
        return None
    return int(eta)


def public_download_status(torrent: dict) -> dict:
    result = {
        key: torrent.get(key)
        for key in (
            "name",
            "state",
            "progress",
            "dlspeed",
            "upspeed",
            "size",
            "amount_left",
            "save_path",
        )
    }
    result["eta"] = download_eta(torrent)
    return result


def public_job(job: dict) -> dict:
    fields = (
        "id",
        "torrent_id",
        "location_id",
        "save_path",
        "actual_save_path",
        "submission_status",
        "info_hash",
        "error_code",
        "message",
        "created_at",
        "updated_at",
    )
    result = {key: job[key] for key in fields}
    result["start_paused"] = bool(job["start_paused"])
    return result
