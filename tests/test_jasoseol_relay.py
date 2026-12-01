import io
import json
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest

from skku_notice import jasoseol_relay as relay
from skku_notice import scheduled_collection as collection
from skku_notice.fetch import FetchError
from skku_notice.jobs import JSS_CAL

NOW = datetime(2026, 11, 30, 3, 0, tzinfo=UTC)
FIXTURES = Path(__file__).parent / "fixtures"
RID = "a" * 32
TOKEN = "ghp_secretsecretsecret"
CFG = relay.RelayConfig(TOKEN, "owner/repo", "jasoseol-relay.yml", "main", wait_seconds=30, poll_seconds=5)


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch):
    monkeypatch.setattr(relay.time, "sleep", lambda _s: None)
    monkeypatch.setattr(collection.time, "sleep", lambda _s: None)


def employment(count, start=NOW - timedelta(days=1), base=1000):
    return {
        "employment": [
            {
                "id": base + i,
                "name": "회사",
                "title": f"인턴 {i}",
                "employments": [{"division": 3}],
                "start_time": (start - timedelta(hours=i)).isoformat(),
                "end_time": (NOW + timedelta(days=9)).isoformat(),
            }
            for i in range(count)
        ]
    }


def zip_of(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        for name, data in files.items():
            bundle.writestr(name, data)
    return buffer.getvalue()


def result_zip(request_id=RID, fetched_at=None, **over):
    data = {
        "request_id": request_id,
        "fetched_at": (fetched_at or NOW).isoformat(),
        "list": employment(2),
        "details": {"1000": "<p>x</p>"},
        "errors": {},
        **over,
    }
    return zip_of({"relay.json": json.dumps(data).encode()})


# ── 입력 검증 ──


@pytest.mark.parametrize(
    "raw", ["1;rm -rf /", "1,$(id)", "1, 2 3", "abc", "1,,2", "1234567890123", "-1", "1\n2"]
)
def test_ids_reject_injection_and_non_numbers(raw):
    with pytest.raises(ValueError):
        relay.parse_ids(raw, 10)


def test_ids_limit_and_empty():
    assert relay.parse_ids("", 5) == []
    assert relay.parse_ids("1, 2,2", 5) == ["1", "2"]
    with pytest.raises(ValueError):
        relay.parse_ids("1,2,3,4,5,6", 5)


def test_fetch_main_rejects_bad_input(monkeypatch, tmp_path):
    monkeypatch.setenv("REQUEST_ID", RID)
    monkeypatch.setenv("HAVE_IDS", "1,$(id)")
    monkeypatch.setenv("EXTRA_IDS", "")
    assert relay._fetch_main(str(tmp_path / "relay.json")) == 2
    monkeypatch.setenv("HAVE_IDS", "")
    monkeypatch.setenv("REQUEST_ID", "short")
    assert relay._fetch_main(str(tmp_path / "relay.json")) == 2


# ── Actions 쪽 본문 선택 ──


def test_build_result_fetches_newest_new_posts_first_and_at_most_five():
    fetched, sleeps = [], []
    result = relay.build_result(
        RID,
        ["1001"],
        ["9", "10", "11"],
        NOW,
        lambda *_: employment(8),
        lambda url: fetched.append(url) or "<p>ok</p>",
        1.5,
        sleeps.append,
    )
    numbers = [u.rsplit("/", 1)[1] for u in fetched]
    assert numbers == ["1000", "1002", "1003", "1004", "1005"]  # 최신 먼저, have 제외, 최대 5건
    assert len(sleeps) == 4 and all(s >= 1.5 for s in sleeps)
    assert result["request_id"] == RID and set(result["details"]) == set(numbers)


def test_build_result_uses_extra_ids_when_room_and_records_failures():
    def detail(url):
        if url.endswith("/9"):
            raise FetchError("x")
        return "<p>ok</p>"

    result = relay.build_result(
        RID, ["1000", "1001"], ["9"], NOW, lambda *_: employment(2), detail, 1.5, lambda _s: None
    )
    assert list(result["details"]) == [] or "9" not in result["details"]
    assert result["errors"] == {"9": "FetchError"}


# ── 서버 쪽 결과 검사 ──


def test_parse_archive_ok():
    result = relay.parse_archive(result_zip(), RID, NOW)
    assert result.detail("https://jasoseol.com/recruit/1000") == "<p>x</p>"
    assert result.post(JSS_CAL, {}, {})["employment"]
    with pytest.raises(FetchError):
        result.detail("https://jasoseol.com/recruit/1001")
    with pytest.raises(FetchError):
        result.post("https://evil.example/x", {}, {})


def test_parse_archive_rejects_wrong_request_id_and_stale_or_future_results():
    with pytest.raises(relay.RelayError):
        relay.parse_archive(result_zip(request_id="b" * 32), RID, NOW)
    with pytest.raises(relay.RelayError):
        relay.parse_archive(result_zip(fetched_at=NOW - timedelta(hours=2)), RID, NOW)
    with pytest.raises(relay.RelayError):
        relay.parse_archive(result_zip(fetched_at=NOW + timedelta(hours=1)), RID, NOW)


def test_parse_archive_rejects_bad_zip_extra_files_and_huge_content():
    with pytest.raises(relay.RelayError):
        relay.parse_archive(b"not a zip", RID, NOW)
    with pytest.raises(relay.RelayError):
        relay.parse_archive(zip_of({"relay.json": b"{}", "extra.txt": b"x"}), RID, NOW)
    with pytest.raises(relay.RelayError):
        relay.parse_archive(zip_of({"../relay.json": b"{}"}), RID, NOW)
    with pytest.raises(relay.RelayError):
        relay.parse_archive(zip_of({"relay.json": b"0" * (relay.MAX_RESULT_BYTES + 10)}), RID, NOW)
    with pytest.raises(relay.RelayError):
        relay.parse_archive(zip_of({"relay.json": b"[1]"}), RID, NOW)


@pytest.mark.parametrize(
    "location,ok",
    [
        ("https://pipelines.actions.githubusercontent.com/x?sig=1", True),
        ("https://productionresultssa1.blob.core.windows.net/a", True),
        ("http://pipelines.actions.githubusercontent.com/x", False),
        ("https://evil.example/githubusercontent.com", False),
        ("https://githubusercontent.com.evil.example/x", False),
        ("https://u:p@pipelines.actions.githubusercontent.com/x", False),
        ("https://pipelines.actions.githubusercontent.com:8443/x", False),
    ],
)
def test_redirect_hosts(location, ok):
    assert relay._redirect_ok(location) is ok


# ── 설정 ──


def test_no_token_means_skip_and_repr_hides_token():
    source = {"relay": {"repo": "owner/repo", "workflow": "jasoseol-relay.yml"}}
    assert relay.load_config(source, {}) is None
    cfg = relay.load_config(source, {relay.TOKEN_ENV: TOKEN})
    assert cfg and TOKEN not in repr(cfg) and cfg.ref == "main"
    with pytest.raises(ValueError):
        relay.load_config({"relay": {"repo": "bad repo", "workflow": "x.yml"}}, {relay.TOKEN_ENV: TOKEN})


# ── GitHub API 흐름(가짜 HTTP) ──


class Github:
    def __init__(
        self,
        *,
        dispatch_status=200,
        conclusion="success",
        status="completed",
        archive=None,
        location="https://pipelines.actions.githubusercontent.com/zip?sig=1",
        artifacts=1,
    ):
        self.requests, self.conclusion, self.status = [], conclusion, status
        self.dispatch_status, self.location, self.archive, self.artifacts = (
            dispatch_status,
            location,
            archive,
            artifacts,
        )
        self.request_id = None
        self.not_found_polls = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        if request.method == "POST" and path.endswith("/dispatches"):
            body = json.loads(request.content)
            self.request_id = body["inputs"]["request_id"]
            assert body["ref"] == "main" and body["return_run_details"] is True
            if self.dispatch_status == 200:
                return httpx.Response(200, json={"workflow_run_id": 77, "run_url": "u", "html_url": "h"})
            return httpx.Response(self.dispatch_status)
        if path.endswith("/workflows/jasoseol-relay.yml/runs"):
            return httpx.Response(
                200,
                json={
                    "workflow_runs": [
                        {"id": 5, "name": "jasoseol-relay " + "f" * 32},
                        {"id": 77, "name": f"jasoseol-relay {self.request_id}"},
                    ]
                },
            )
        if path.endswith("/runs/77"):
            if self.not_found_polls > 0:
                self.not_found_polls -= 1
                return httpx.Response(404)
            return httpx.Response(200, json={"status": self.status, "conclusion": self.conclusion})
        if path.endswith("/runs/77/artifacts"):
            items = [{"id": 9, "name": "jasoseol-relay", "expired": False}] * self.artifacts
            return httpx.Response(200, json={"artifacts": items})
        if path.endswith("/artifacts/9/zip"):
            return httpx.Response(302, headers={"location": self.location})
        if request.url.host.endswith("githubusercontent.com"):
            assert "authorization" not in request.headers  # 서명된 주소에 토큰을 보내지 않는다
            return httpx.Response(200, content=self.archive())
        return httpx.Response(404)

    def client(self):
        return httpx.Client(transport=httpx.MockTransport(self.handler))


def archive_for(github):
    return lambda: result_zip(request_id=github.request_id, fetched_at=datetime.now(UTC))


@pytest.mark.parametrize("dispatch_status", [200, 204])
def test_run_relay_happy_path_with_and_without_run_details(dispatch_status):
    github = Github(dispatch_status=dispatch_status)
    github.archive = archive_for(github)
    result = relay.run_relay(CFG, ["1"], ["2"], NOW, github.client())
    assert result.details == {"1000": "<p>x</p>"}
    assert all(
        r.headers.get("authorization") == f"Bearer {TOKEN}"
        for r in github.requests
        if r.url.host == "api.github.com"
    )


def test_run_relay_waits_through_404_right_after_dispatch(monkeypatch):
    monkeypatch.setattr(relay.time, "sleep", lambda _s: None)
    github = Github()
    github.not_found_polls = 2
    github.archive = archive_for(github)
    cfg = relay.RelayConfig(TOKEN, "owner/repo", "jasoseol-relay.yml", wait_seconds=300, poll_seconds=5)
    result = relay.run_relay(cfg, [], [], NOW, github.client())
    assert result.details == {"1000": "<p>x</p>"}


def test_run_relay_workflow_failure_and_timeout_are_relay_errors_without_token():
    for github in (Github(conclusion="failure"), Github(status="in_progress", conclusion=None)):
        github.archive = archive_for(github)
        cfg = relay.RelayConfig(TOKEN, "owner/repo", "jasoseol-relay.yml", wait_seconds=0, poll_seconds=5)
        with pytest.raises(relay.RelayError) as caught:
            relay.run_relay(cfg, [], [], NOW, github.client())
        assert TOKEN not in str(caught.value)


def test_run_relay_rejects_bad_redirect_missing_artifact_and_oversize():
    github = Github(location="https://evil.example/zip")
    github.archive = archive_for(github)
    with pytest.raises(relay.RelayError):
        relay.run_relay(CFG, [], [], NOW, github.client())
    github = Github(artifacts=0)
    github.archive = archive_for(github)
    with pytest.raises(relay.RelayError):
        relay.run_relay(CFG, [], [], NOW, github.client())
    github = Github()
    github.archive = lambda: b"0" * (relay.MAX_ARCHIVE_BYTES + 1)
    with pytest.raises(relay.RelayError):
        relay.run_relay(CFG, [], [], NOW, github.client())


def test_transport_errors_do_not_leak_token():
    def boom(request):
        raise httpx.ConnectError("failed " + request.headers["authorization"])

    client = httpx.Client(transport=httpx.MockTransport(boom))
    with pytest.raises(relay.RelayError) as caught:
        relay.run_relay(CFG, [], [], NOW, client)
    assert TOKEN not in str(caught.value) and TOKEN not in repr(caught.value.__cause__)


# ── run_external_collection 연결 ──


class Store:
    def __init__(self, rows=None):
        self.sources, self.rows = {}, rows or {}

    def source(self, source_id):
        return self.sources.get(source_id)

    def notices(self, source_id, numbers):
        return {
            f"{source_id}/{n}": self.rows[f"{source_id}/{n}"]
            for n in numbers
            if f"{source_id}/{n}" in self.rows
        }

    def unfetched_external(self, source_id, limit=50):
        return [r for r in self.rows.values() if r["source_id"] == source_id and not r.get("fetched_at")]

    def fetched_external_numbers(self, source_id, limit=300):
        return [
            r["article_no"] for r in self.rows.values() if r["source_id"] == source_id and r.get("fetched_at")
        ]

    def upsert(self, table, rows):
        for row in rows:
            (self.sources if table == "platform_sources" else self.rows)[row["id"]] = row


JSS_SOURCE = {
    "id": "jasoseol-intern",
    "kind": "jasoseol",
    "name": "자소설닷컴",
    "url": "https://jasoseol.com/recruit",
    "external": True,
    "relay": {"repo": "owner/repo", "workflow": "jasoseol-relay.yml"},
}
LINK_SOURCE = {
    "id": "linkareer-intern",
    "kind": "linkareer",
    "name": "링커리어",
    "url": "https://linkareer.com/list/intern",
    "external": True,
}
SETTINGS = {"user_agent": "t", "timeout_seconds": 5, "request_gap_seconds": 0, "sources": [JSS_SOURCE]}


def linkareer_post(url, body, headers):
    return {"data": {"activities": {"nodes": []}}}


def test_relay_result_creates_the_same_rows_as_direct_collection(monkeypatch):
    detail_html = (FIXTURES / "jasoseol_view_public.html").read_text()
    result = relay.RelayResult(employment(3, base=107002), {"107002": detail_html}, {})
    calls = []
    monkeypatch.setenv(relay.TOKEN_ENV, TOKEN)
    monkeypatch.setattr(
        relay, "run_relay", lambda cfg, have, extra, *a, **k: calls.append((have, extra)) or result
    )
    store = Store()
    assert collection.run_external_collection(SETTINGS, store, NOW) == (3, 0)
    assert calls == [([], [])]
    rows = {k: v for k, v in store.rows.items()}
    assert set(rows) == {f"jasoseol-intern/{n}" for n in (107002, 107003, 107004)}
    assert rows["jasoseol-intern/107002"]["fetched_at"]
    assert (
        rows["jasoseol-intern/107003"]["fetched_at"] is None
    )  # relay에 없으면 기존처럼 비워 두고 다음에 다시
    assert store.sources["jasoseol-intern"]["last_success_at"]


def test_relay_receives_have_and_stale_ids_from_the_store(monkeypatch):
    base = {
        "source_id": "jasoseol-intern",
        "title": "t",
        "category": "인턴",
        "url": "u",
        "pinned": False,
        "posted_on": (NOW - timedelta(days=3)).date().isoformat(),
        "deadline": None,
        "first_seen": NOW.isoformat(),
        "body": None,
        "body_html": None,
        "attachments": [],
        "images": [],
        "changed_at": None,
        "change_kind": None,
        "previous_title": None,
    }
    rows = {
        "jasoseol-intern/50": {
            **base,
            "id": "jasoseol-intern/50",
            "article_no": "50",
            "fetched_at": NOW.isoformat(),
        },
        "jasoseol-intern/60": {**base, "id": "jasoseol-intern/60", "article_no": "60", "fetched_at": None},
    }
    calls = []
    monkeypatch.setenv(relay.TOKEN_ENV, TOKEN)
    monkeypatch.setattr(
        relay,
        "run_relay",
        lambda cfg, have, extra, *a, **k: (
            calls.append((have, extra)) or relay.RelayResult(employment(1), {}, {})
        ),
    )
    collection.run_external_collection(SETTINGS, Store(rows), NOW)
    assert calls == [(["50"], ["60"])]


def test_no_token_skips_only_jasoseol_and_other_boards_run(monkeypatch):
    monkeypatch.delenv(relay.TOKEN_ENV, raising=False)
    monkeypatch.setattr(relay, "run_relay", lambda *a, **k: pytest.fail("Actions를 실행하면 안 돼요"))
    settings = {**SETTINGS, "sources": [JSS_SOURCE, LINK_SOURCE]}
    store = Store()
    assert collection.run_external_collection(settings, store, NOW, linkareer_post) == (0, 0)
    assert "jasoseol-intern" not in store.sources and "linkareer-intern" in store.sources


def test_relay_failure_fails_only_that_source(monkeypatch):
    monkeypatch.setenv(relay.TOKEN_ENV, TOKEN)

    def fail(*a, **k):
        raise relay.RelayError("workflow 시간 초과")

    monkeypatch.setattr(relay, "run_relay", fail)
    settings = {**SETTINGS, "sources": [JSS_SOURCE, LINK_SOURCE]}
    store = Store()
    assert collection.run_external_collection(settings, store, NOW, linkareer_post) == (0, 1)
    assert "linkareer-intern" in store.sources and "jasoseol-intern" not in store.sources


def test_hourly_interval_prevents_dispatch(monkeypatch):
    monkeypatch.setenv(relay.TOKEN_ENV, TOKEN)
    monkeypatch.setattr(relay, "run_relay", lambda *a, **k: pytest.fail("Actions를 실행하면 안 돼요"))
    store = Store()
    store.sources["jasoseol-intern"] = {"last_success_at": (NOW - timedelta(minutes=10)).isoformat()}
    assert collection.run_external_collection(SETTINGS, store, NOW) == (0, 0)


# ── 본문 선택 기준(서버와 Actions 공용) ──


def test_pick_detail_numbers_same_day_keeps_list_order_and_caps_at_five():
    from skku_notice.jobs import pick_detail_numbers

    day = NOW.date()
    listed = [(str(n), day) for n in range(1, 9)]
    assert pick_detail_numbers(listed, set(), [], NOW) == ["1", "2", "3", "4", "5"]
    assert pick_detail_numbers(listed, {"2"}, [], NOW) == ["1", "3", "4", "5", "6"]


def test_pick_detail_numbers_newer_day_first_and_old_posts_skipped():
    from skku_notice.jobs import pick_detail_numbers

    listed = [
        ("1", NOW.date() - timedelta(days=2)),
        ("2", NOW.date()),
        ("3", NOW.date() - timedelta(days=60)),
    ]
    assert pick_detail_numbers(listed, set(), [], NOW) == ["2", "1"]


def test_pick_detail_numbers_extra_fills_remaining_but_skips_listed_numbers():
    from skku_notice.jobs import pick_detail_numbers

    listed = [("1", NOW.date()), ("2", NOW.date())]
    assert pick_detail_numbers(listed, set(), ["2", "90", "91", "92", "93"], NOW) == [
        "1",
        "2",
        "90",
        "91",
        "92",
    ]
    assert pick_detail_numbers(listed, {"1", "2"}, ["1", "90"], NOW) == ["90"]


# ── 전부 실패 경고, 예상 밖 예외 ──


def test_warns_when_every_relayed_body_failed(monkeypatch, capsys):
    monkeypatch.setenv(relay.TOKEN_ENV, TOKEN)
    monkeypatch.setattr(
        relay, "run_relay", lambda *a, **k: relay.RelayResult(employment(2), {}, {"1000": "x"})
    )
    collection.run_external_collection(SETTINGS, Store(), NOW)
    assert "jasoseol-intern: 본문 중계 2건 모두 실패" in capsys.readouterr().out


def test_unexpected_exception_fails_only_that_source_without_leaking(monkeypatch, capsys):
    monkeypatch.setenv(relay.TOKEN_ENV, TOKEN)

    def odd(*a, **k):
        raise AttributeError("'list' object has no attribute 'get' " + TOKEN)

    monkeypatch.setattr(relay, "run_relay", odd)
    assert collection.run_external_collection(SETTINGS, Store(), NOW) == (0, 1)
    assert TOKEN not in capsys.readouterr().out


def test_run_relay_turns_odd_github_shapes_into_relay_errors():
    def handler(request):
        if request.method == "POST":
            return httpx.Response(200, json=[1, 2])
        return httpx.Response(200, json=[])

    client = httpx.Client(transport=httpx.MockTransport(handler))
    cfg = relay.RelayConfig(TOKEN, "owner/repo", "jasoseol-relay.yml", wait_seconds=0, poll_seconds=5)
    with pytest.raises(relay.RelayError) as caught:
        relay.run_relay(cfg, [], [], NOW, client)
    assert TOKEN not in str(caught.value)


# ── 서비스 분리 ──


def test_jasoseol_mode_selects_sources(monkeypatch):
    monkeypatch.setenv(relay.TOKEN_ENV, TOKEN)
    calls = []
    monkeypatch.setattr(
        relay, "run_relay", lambda *a, **k: calls.append(1) or relay.RelayResult(employment(1), {}, {})
    )
    settings = {**SETTINGS, "sources": [JSS_SOURCE, LINK_SOURCE]}
    collection.run_external_collection(settings, Store(), NOW, linkareer_post, jasoseol="skip")
    assert calls == []
    store = Store()
    collection.run_external_collection(settings, store, NOW, linkareer_post, jasoseol="only")
    assert calls == [1] and "linkareer-intern" not in store.sources


# ── urllib 전송(Actions 쪽) ──

from skku_notice import fetch as fetch_mod  # noqa: E402
from skku_notice.fetch import UnsafeURL  # noqa: E402

JSS_URL = "https://jasoseol.com/employment/calendar_list.json"


@pytest.fixture
def public_dns(monkeypatch):
    monkeypatch.setattr(fetch_mod, "_resolve_addresses", lambda host: {"93.184.216.34"})
    monkeypatch.setattr(fetch_mod.time, "sleep", lambda _s: None)


def script(monkeypatch, replies):
    calls = []
    queue = list(replies)

    def fake(request, timeout):
        calls.append(request)
        reply = queue.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(fetch_mod, "_stdlib_open", fake)
    return calls


def test_stdlib_post_success_sends_expected_request(public_dns, monkeypatch):
    calls = script(monkeypatch, [(200, b'{"ok": 1}')])
    assert fetch_mod.fetch_json_post_stdlib(JSS_URL, {"a": 1}, "UA", 5, {"X-Y": "z"}) == {"ok": 1}
    req = calls[0]
    assert req.get_method() == "POST" and json.loads(req.data) == {"a": 1}
    headers = {k.lower(): v for k, v in req.header_items()}
    assert headers["user-agent"] == "UA" and headers["content-type"] == "application/json"
    assert headers["x-y"] == "z" and "accept-encoding" not in headers


def test_stdlib_post_403_is_not_retried(public_dns, monkeypatch):
    calls = script(monkeypatch, [(403, b"")])
    with pytest.raises(FetchError, match="jasoseol.com: HTTP 403"):
        fetch_mod.fetch_json_post_stdlib(JSS_URL, {}, "UA", 5)
    assert len(calls) == 1


def test_stdlib_post_retries_503_then_succeeds(public_dns, monkeypatch):
    calls = script(monkeypatch, [(503, b""), TimeoutError(), (200, b"{}")])
    assert fetch_mod.fetch_json_post_stdlib(JSS_URL, {}, "UA", 5) == {}
    assert len(calls) == 3


def test_stdlib_post_gives_up_after_three_attempts(public_dns, monkeypatch):
    calls = script(monkeypatch, [(503, b"")] * 3)
    with pytest.raises(FetchError, match="after 3 attempts"):
        fetch_mod.fetch_json_post_stdlib(JSS_URL, {}, "UA", 5)
    assert len(calls) == 3


def test_stdlib_redirect_is_rejected_by_real_opener(public_dns):
    import http.server
    import threading

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(302)
            self.send_header("Location", "https://example.com/")
            self.end_headers()

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        request = fetch_mod.urllib.request.Request(f"http://127.0.0.1:{server.server_port}/")
        status, _ = fetch_mod._stdlib_open(request, 5)
    finally:
        server.shutdown()
        server.server_close()
    assert status == 302


def test_stdlib_redirect_status_is_fetch_error(public_dns, monkeypatch):
    calls = script(monkeypatch, [(302, b"")])
    with pytest.raises(FetchError, match="HTTP 302"):
        fetch_mod.fetch_json_post_stdlib(JSS_URL, {}, "UA", 5)
    assert len(calls) == 1


@pytest.mark.parametrize(
    "url",
    ["https://evil.example/x", "http://jasoseol.com/x", "https://jasoseol.com:8443/x"],
)
def test_stdlib_post_rejects_unsafe_urls(public_dns, monkeypatch, url):
    calls = script(monkeypatch, [])
    with pytest.raises(UnsafeURL):
        fetch_mod.fetch_json_post_stdlib(url, {}, "UA", 5)
    assert not calls


def test_stdlib_post_rejects_private_address(monkeypatch):
    monkeypatch.setattr(fetch_mod, "_resolve_addresses", lambda host: {"10.0.0.5"})
    calls = script(monkeypatch, [])
    with pytest.raises(UnsafeURL):
        fetch_mod.fetch_json_post_stdlib(JSS_URL, {}, "UA", 5)
    assert not calls


def test_stdlib_rejects_oversize_and_bad_json(public_dns, monkeypatch):
    script(monkeypatch, [(200, b"x" * (fetch_mod.STDLIB_MAX_BYTES + 1))])
    with pytest.raises(FetchError, match="too large"):
        fetch_mod.fetch_json_post_stdlib(JSS_URL, {}, "UA", 5)
    script(monkeypatch, [(200, b"<html>")])
    with pytest.raises(FetchError, match="invalid JSON"):
        fetch_mod.fetch_json_post_stdlib(JSS_URL, {}, "UA", 5)


def test_stdlib_detail_success_and_403(public_dns, monkeypatch):
    monkeypatch.setattr(fetch_mod, "_source_hosts", lambda: {"jasoseol.com"})
    calls = script(monkeypatch, [(200, "<p>가</p>".encode()), (403, b"")])
    assert fetch_mod.fetch_detail_stdlib("https://jasoseol.com/recruit/1", "UA", 5) == "<p>가</p>"
    headers = {k.lower(): v for k, v in calls[0].header_items()}
    assert headers["accept-language"] == "ko" and "accept-encoding" not in headers
    with pytest.raises(FetchError, match="HTTP 403"):
        fetch_mod.fetch_detail_stdlib("https://jasoseol.com/recruit/1", "UA", 5)


def test_fetch_main_writes_list_error_and_returns_zero(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("REQUEST_ID", RID)
    monkeypatch.setenv("HAVE_IDS", "")
    monkeypatch.setenv("EXTRA_IDS", "")

    def blocked(*a, **k):
        raise FetchError("jasoseol.com: HTTP 403 " + "x" * 300)

    monkeypatch.setattr(relay, "fetch_json_post_stdlib", blocked)
    out = tmp_path / "relay.json"
    assert relay._fetch_main(str(out)) == 0
    data = json.loads(out.read_text(encoding="utf-8"))
    assert set(data) == {"request_id", "fetched_at", "list_error"}
    assert data["request_id"] == RID and len(data["list_error"]) <= 120
    assert "HTTP 403" in capsys.readouterr().out


def test_parse_archive_list_error_becomes_relay_error():
    payload = {"request_id": RID, "fetched_at": NOW.isoformat(), "list_error": "jasoseol.com: HTTP 403\n"}
    with pytest.raises(relay.RelayError, match=r"자소설 목록 실패 \(jasoseol.com: HTTP 403\)"):
        relay.parse_archive(zip_of({"relay.json": json.dumps(payload).encode()}), RID, NOW)
    with pytest.raises(relay.RelayError, match="요청과 맞지 않는"):
        other = {**payload, "request_id": "b" * 32}
        relay.parse_archive(zip_of({"relay.json": json.dumps(other).encode()}), RID, NOW)
    stale = {**payload, "fetched_at": (NOW - timedelta(hours=2)).isoformat()}
    with pytest.raises(relay.RelayError, match="오래된"):
        relay.parse_archive(zip_of({"relay.json": json.dumps(stale).encode()}), RID, NOW)
