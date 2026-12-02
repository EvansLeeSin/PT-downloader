from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import parse_qs

import httpx
import pytest
import respx

from app.clients import pttime
from app.clients.pttime import PTTimeClient, parse_size
from app.clients.sites import parse_resource_id, site_client
from app.errors import AppError
from app.models import Settings

BASE = "https://pttime.test"
COOKIE = "c_secure_uid=1; c_secure_pass=cookie-never-expose"
PASSKEY = "0123456789abcdef0123456789abcdef"
FIXTURES = Path(__file__).parent / "fixtures" / "pttime"


def page(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


def client(**overrides):
    values = {"pttime_url": BASE, "pttime_cookie": COOKIE, "pttime_passkey": PASSKEY}
    return PTTimeClient(Settings(**{**values, **overrides}))


@pytest.fixture(autouse=True)
def fixed_now(monkeypatch):
    # Fixture promotions end on 2026-12-05/08 (UTC+8); pin "now" before that.
    monkeypatch.setattr(pttime, "_now", lambda: datetime(2026, 12, 2, 3, 0, tzinfo=UTC))


def query(request) -> dict:
    return {key: values[0] for key, values in parse_qs(request.url.query.decode()).items()}


@respx.mock
def test_search_parses_live_page():
    route = respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text=page("search.html"))
    )
    result = client().search("2012", 1, 20, [], False)
    request = route.calls.last.request
    assert query(request) == {
        "search": "2012",
        "search_area": "1",
        "incldead": "1",
        "spstate": "0",
        "page": "0",
    }
    assert request.headers["cookie"] == COOKIE
    assert request.headers["referer"] == BASE + "/"
    assert (result.page, result.page_size, result.total, result.has_more) == (1, 50, 1832, True)
    items = {item.id: item for item in result.items}
    assert list(items) == [
        "pttime:131933",
        "pttime:53968",
        "pttime:131873",
        "pttime:131679",
        "pttime:131537",
        "pttime:131695",
    ]
    first = items["pttime:131933"]
    assert first.title.startswith("Snow White and the Huntsman 2012 Extended Cut UHD")
    assert first.description == "白雪公主与猎人 | 2012"
    assert first.size_bytes == parse_size("17.73 GB") == int(17.73 * 1024**3)
    assert (first.seeders, first.leechers) == (68, 13)
    assert first.published_at == "2026-12-01T11:22:38+00:00"
    assert first.category == "401"
    assert first.detail_url == BASE + "/details.php?id=131933"
    assert first.promotion.model_dump() == {
        "type": "free",
        "download_factor": 0.0,
        "upload_factor": 1.0,
        "expires_at": "2026-12-08T11:22:38+00:00",
    }
    # Permanent 50% with no end time.
    half = items["pttime:53968"].promotion
    assert (half.type, half.download_factor, half.expires_at) == ("discount", 0.5, None)
    assert items["pttime:131873"].labels == ["中字"]
    assert items["pttime:131873"].promotion.type == "normal"
    # font.promotion.bb is a subtitle marker, not a discount.
    assert items["pttime:131679"].promotion.type == "normal"
    two_up_free = items["pttime:131537"].promotion
    assert (two_up_free.type, two_up_free.upload_factor) == ("free", 2.0)
    dumped = result.model_dump_json()
    assert "cookie-never-expose" not in dumped and PASSKEY not in dumped


@respx.mock
def test_search_filters_adult_page_and_categories():
    route = respx.get(BASE + "/adults.php").mock(
        return_value=httpx.Response(200, text=page("adults.html"))
    )
    result = client().search("venu", 3, 20, ["441", "445"], True, "adult")
    assert query(route.calls.last.request) == {
        "search": "venu",
        "search_area": "1",
        "incldead": "1",
        "spstate": "2",
        "page": "2",
        "cat441": "1",
        "cat445": "1",
    }
    first = result.items[0]
    assert first.id == "pttime:131928"
    assert first.category == "441"
    # Typed tags only; bare span.tags hold actor names.
    assert first.labels == ["已刮削", "中字"]
    assert result.total == 29147


@respx.mock
def test_search_imdb_uses_description_area():
    route = respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text=page("search.html"))
    )
    client().search("tt1735898", 1, 20, [], False)
    assert query(route.calls.last.request)["search_area"] == "3"


def test_search_rejects_non_numeric_category():
    with pytest.raises(AppError) as error:
        client().search("x", 1, 20, ["401&x=1"], False)
    assert error.value.code == "INVALID_CATEGORY"


@respx.mock
def test_search_empty_result():
    respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text=page("empty.html"))
    )
    result = client().search("zzqqxxnotexist987", 1, 20, [], False)
    assert (result.items, result.total, result.has_more) == ([], 0, False)


@respx.mock
@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(302, headers={"location": "login.php?returnto=torrents.php"}),
        httpx.Response(200, text="<html><form action='takelogin.php'></form></html>"),
        httpx.Response(403),
    ],
)
def test_logged_out_is_auth_error(response):
    respx.get(BASE + "/torrents.php").mock(return_value=response)
    with pytest.raises(AppError) as error:
        client().search("2012", 1, 20, [], False)
    assert error.value.code == "SITE_AUTH_FAILED"
    assert "cookie-never-expose" not in error.value.message


@respx.mock
def test_unexpected_page_is_not_an_empty_result():
    respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text="<a href='logout.php'>退出</a><p>维护中</p>")
    )
    with pytest.raises(AppError) as error:
        client().search("2012", 1, 20, [], False)
    assert error.value.code == "SITE_INVALID_RESPONSE"


def test_cookie_required():
    with pytest.raises(AppError) as error:
        client(pttime_cookie="").search("2012", 1, 20, [], False)
    assert error.value.code == "SITE_NOT_CONFIGURED"


@respx.mock
def test_expired_promotion_is_unknown(monkeypatch):
    monkeypatch.setattr(pttime, "_now", lambda: datetime(2027, 1, 1, tzinfo=UTC))
    respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text=page("search.html"))
    )
    items = {item.id: item for item in client().search("2012", 1, 20, [], False).items}
    assert items["pttime:131933"].promotion.type == "unknown"
    # Without an end time a promotion cannot expire.
    assert items["pttime:53968"].promotion.type == "discount"


@respx.mock
def test_detail_and_lookup():
    route = respx.get(BASE + "/details.php").mock(
        return_value=httpx.Response(200, text=page("detail.html"))
    )
    item = client().detail("pttime:131933")
    assert query(route.calls.last.request) == {"id": "131933", "hit": "1"}
    assert item.title == (
        "Snow White and the Huntsman 2012 Extended Cut UHD BluRay 2160p DDP 7.1 HDR x265-hallowed"
    )
    assert item.description == "白雪公主与猎人 | 2012"
    assert item.size_bytes == parse_size("17.73GB")
    assert (item.seeders, item.leechers) == (68, 13)
    assert item.published_at == "2026-12-01T11:22:38+00:00"
    assert item.promotion.type == "free"
    assert item.promotion.expires_at == "2026-12-08T11:22:38+00:00"
    result = client().lookup("131933", 1, 20)
    assert [entry.id for entry in result.items] == ["pttime:131933"]
    assert client().lookup("131933", 2, 20).items == []


@respx.mock
def test_missing_detail():
    respx.get(BASE + "/details.php").mock(
        return_value=httpx.Response(200, text=page("missing.html"))
    )
    with pytest.raises(AppError) as error:
        client().detail("pttime:999999999")
    assert (error.value.code, error.value.status) == ("TORRENT_NOT_FOUND", 404)
    with pytest.raises(AppError) as error:
        client().lookup("999999999", 1, 20)
    assert (error.value.code, error.value.status) == ("TORRENT_LOOKUP_FAILED", 404)


@respx.mock
def test_download_uses_passkey_without_cookie(torrent_bytes):
    route = respx.get(BASE + "/download.php").mock(
        return_value=httpx.Response(
            200, content=torrent_bytes, headers={"content-type": "application/x-bittorrent"}
        )
    )
    assert client().download("pttime:131933") == torrent_bytes
    request = route.calls.last.request
    assert query(request) == {"id": "131933", "passkey": PASSKEY}
    assert "cookie" not in request.headers


@respx.mock
@pytest.mark.parametrize(
    ("response", "code"),
    [
        (httpx.Response(403, text="Invalid Passkey"), "SITE_AUTH_FAILED"),
        (httpx.Response(302, headers={"location": "/login.php"}), "TORRENT_FETCH_FAILED"),
        (httpx.Response(200, text="<html>种子不存在</html>"), "TORRENT_FETCH_FAILED"),
    ],
)
def test_download_failures(response, code):
    respx.get(BASE + "/download.php").mock(return_value=response)
    with pytest.raises(AppError) as error:
        client().download("pttime:1")
    assert error.value.code == code
    assert PASSKEY not in error.value.message


@respx.mock
def test_download_network_error_hides_passkey():
    respx.get(BASE + "/download.php").mock(side_effect=httpx.ConnectError("boom " + PASSKEY))
    with pytest.raises(AppError) as error:
        client().download("pttime:1")
    assert PASSKEY not in error.value.message


def test_download_requires_passkey():
    with pytest.raises(AppError) as error:
        client(pttime_passkey="").download("pttime:1")
    assert error.value.code == "SITE_NOT_CONFIGURED"


HOME = (
    "<a href='userdetails.php?id=1' class='PowerUser_Name'><b>tester</b></a>"
    "<a href='logout.php'>退出</a>"
    "<a href='download.php?id=5&passkey={passkey}&uid=1'>📥</a>"
)


@respx.mock
def test_connection_test_checks_passkey():
    respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text=HOME.format(passkey=PASSKEY.upper()))
    )
    assert client().test() == {"connected": True, "username": "tester", "passkey_verified": True}
    respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text=HOME.format(passkey="f" * 32))
    )
    with pytest.raises(AppError) as error:
        client().test()
    assert error.value.code == "SITE_PASSKEY_MISMATCH"
    assert PASSKEY not in error.value.message and "f" * 32 not in error.value.message


@pytest.mark.parametrize(
    ("keyword", "site", "expected"),
    [
        ("pttime:123", "mteam", ("pttime", "123")),
        ("PTTIME: 123", "mteam", ("pttime", "123")),
        ("mteam:123", "pttime", ("mteam", "123")),
        ("#123", "pttime", ("pttime", "123")),
        ("#123", "mteam", ("mteam", "123")),
        ("https://www.pttime.org/details.php?id=131933&hit=1", "mteam", ("pttime", "131933")),
        ("https://kp.m-team.cc/detail/123", "pttime", ("mteam", "123")),
        ("2012", "pttime", None),
        ("https://www.pttime.org/details.php?id=0", "pttime", None),
        ("pttime:abc", "pttime", None),
    ],
)
def test_parse_resource_id(keyword, site, expected):
    assert parse_resource_id(keyword, site) == expected


def test_site_registry():
    assert isinstance(site_client("pttime", Settings()), PTTimeClient)
    with pytest.raises(AppError):
        site_client("other", Settings())


def test_settings_validation():
    config = Settings(pttime_cookie="Cookie: a=1; b=2", pttime_passkey=PASSKEY.upper())
    assert config.pttime_cookie == "a=1; b=2"
    assert config.pttime_passkey == PASSKEY
    for bad in (
        {"pttime_cookie": "a=1\r\nX-Evil: 1"},
        {"pttime_passkey": "not-a-passkey"},
        {"pttime_url": "http://www.pttime.org"},
        {"pttime_user_agent": "UA\nX: 1"},
    ):
        with pytest.raises(ValueError):
            Settings(**bad)
    assert "cookie-never-expose" not in repr(Settings(pttime_cookie=COOKIE))


# ---- API wiring -------------------------------------------------------------


def configure_pttime(admin, **overrides):
    body = {
        "site_url": "https://mteam.test",
        "site_api_url": "https://api.mteam.test",
        "qb_url": "http://qb.test:8080",
        "qb_username": "admin",
        "pttime_url": BASE,
        "pttime_cookie": COOKIE,
        "pttime_passkey": PASSKEY,
        **overrides,
    }
    result = admin.put("/api/v1/admin/settings", json=body)
    assert result.status_code == 200, result.text
    return result


def test_settings_keep_pttime_secrets_hidden_and_retained(configured):
    view = configure_pttime(configured).json()
    assert view["pttime_cookie_configured"] and view["pttime_passkey_configured"]
    assert "pttime_cookie" not in view and "pttime_passkey" not in view
    text = configured.get("/api/v1/admin/settings").text
    assert "cookie-never-expose" not in text and PASSKEY not in text
    # null keeps the stored secret; "" clears it.
    configure_pttime(configured, pttime_cookie=None, pttime_passkey=None)
    store = configured.app.state.store
    assert store.settings().pttime_cookie == COOKIE
    assert store.settings().pttime_passkey == PASSKEY
    configure_pttime(configured, pttime_cookie=None, pttime_passkey="")
    assert store.settings().pttime_passkey == ""
    # The M-Team key from the fixture was untouched throughout.
    assert store.settings().site_api_key == "site-key-never-expose"


@respx.mock
def test_search_endpoint_routes_to_pttime(configured):
    configure_pttime(configured)
    route = respx.get(BASE + "/torrents.php").mock(
        return_value=httpx.Response(200, text=page("search.html"))
    )
    result = configured.get("/api/v1/torrents/search", params={"keyword": "2012", "site": "pttime"})
    assert result.status_code == 200
    assert result.json()["items"][0]["id"] == "pttime:131933"
    assert route.call_count == 1
    assert (
        configured.get(
            "/api/v1/torrents/search", params={"keyword": "2012", "site": "other"}
        ).status_code
        == 422
    )


@respx.mock
def test_detail_endpoint_and_id_search_use_pttime(configured):
    configure_pttime(configured)
    route = respx.get(BASE + "/details.php").mock(
        return_value=httpx.Response(200, text=page("detail.html"))
    )
    assert configured.get("/api/v1/torrents/pttime:131933").json()["seeders"] == 68
    # A pasted detail link selects PTTime even when M-Team is the chosen site.
    result = configured.get(
        "/api/v1/torrents/search",
        params={"keyword": BASE + "/details.php?id=131933&hit=1", "site": "mteam"},
    )
    assert [item["id"] for item in result.json()["items"]] == ["pttime:131933"]
    assert route.call_count == 2


def test_pttime_download_requires_passkey(configured):
    configure_pttime(configured, pttime_passkey="")
    result = configured.post(
        "/api/v1/downloads",
        json={"torrent_id": "pttime:131933"},
        headers={"Idempotency-Key": "pttime-action-1"},
    )
    assert (result.status_code, result.json()["error"]["code"]) == (409, "NOT_CONFIGURED")
    assert "PTTime" in result.json()["error"]["message"]
    assert (
        configured.post(
            "/api/v1/downloads",
            json={"torrent_id": "other:1"},
            headers={"Idempotency-Key": "pttime-action-2"},
        ).status_code
        == 422
    )


def test_worker_downloads_from_site_named_by_prefix(configured, worker_mocks, monkeypatch):
    site, qb, _ = worker_mocks
    configure_pttime(configured)
    seen = []
    monkeypatch.setattr("app.service.site_client", lambda name, config: seen.append(name) or site)
    result = configured.post(
        "/api/v1/downloads",
        json={"torrent_id": "pttime:131933"},
        headers={"Idempotency-Key": "pttime-action-3"},
    )
    assert result.status_code == 202
    assert configured.app.state.worker.run_once()
    assert seen == ["pttime"]
    site.download.assert_called_once_with("pttime:131933")
    job = configured.app.state.store.job(result.json()["id"])
    assert job["submission_status"] == "added"
