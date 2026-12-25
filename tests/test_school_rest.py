"""학교 서버의 거절(429·403·연결 시간 초과)을 지키는지. 실제 요청은 없다."""
import json
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from types import SimpleNamespace

import httpx
import pytest

from skku_notice import board_probe, fetch, ocr_collection, school_rest, skku_login
from skku_notice import scheduled_collection as job

URL = "https://cse.skku.edu/notice.do"
OTHER = "https://sw.skku.edu/notice.do"
NOW = datetime(2026, 11, 7, 12, tzinfo=UTC)


class Client:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.urls = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def get(self, url):
        self.urls.append(url)
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


@pytest.fixture
def clock(monkeypatch):
    now = [NOW.timestamp()]
    monkeypatch.setattr(school_rest.time, "time", lambda: now[0])
    monkeypatch.setattr(fetch.time, "sleep", lambda _: None)
    monkeypatch.setattr(fetch, "_validate_notice_url", lambda *_, **__: None)
    monkeypatch.setattr(fetch, "_login_session_for", lambda _: None)
    return now


def install(monkeypatch, outcomes):
    client = Client(outcomes)
    monkeypatch.setattr(fetch.httpx, "Client", lambda **_: client)
    return client


def get(url=URL):
    return fetch.fetch_list(url, "agent", 2)


def assert_rests(monkeypatch, clock, seconds, url=URL):
    """다음 실행(reset)에서도 seconds 동안 요청하지 않고, 지나면 다시 요청한다."""
    school_rest.reset()
    client = install(monkeypatch, [httpx.Response(200, text="ok")])
    clock[0] += seconds - 1
    with pytest.raises(fetch.RestingError):
        get(url)
    assert client.urls == []
    clock[0] += 2
    assert get(url) == "ok"


@pytest.mark.parametrize("header,seconds", [
    (None, 3600),
    ("120", 120),
    ("7200", 7200),
    (format_datetime(NOW + timedelta(seconds=300), usegmt=True), 300),
    ("soon", 3600),
])
def test_429_is_not_retried_and_honors_retry_after(monkeypatch, clock, header, seconds, caplog):
    headers = {"Retry-After": header} if header else {}
    client = install(monkeypatch, [httpx.Response(429, headers=headers)])
    with pytest.raises(fetch.BlockedError, match="429"):
        get()
    assert len(client.urls) == 1
    assert "429" in caplog.text and "cse.skku.edu" in caplog.text
    with pytest.raises(fetch.RestingError):
        get()
    assert_rests(monkeypatch, clock, seconds)


def test_past_retry_after_still_blocks_this_run(monkeypatch, clock):
    client = install(monkeypatch, [httpx.Response(429, headers={"Retry-After": "0"})])
    with pytest.raises(fetch.BlockedError):
        get()
    with pytest.raises(fetch.RestingError):
        get()
    assert len(client.urls) == 1


def test_403_rests_only_that_host(monkeypatch, clock):
    client = install(monkeypatch, [httpx.Response(403), httpx.Response(200, text="ok")])
    with pytest.raises(fetch.BlockedError, match="403"):
        get()
    with pytest.raises(fetch.RestingError):
        fetch.fetch_list("https://cse.skku.edu/other.do", "agent", 2)
    assert get(OTHER) == "ok"
    assert client.urls == [URL, OTHER]
    assert_rests(monkeypatch, clock, 3600)


def test_detail_and_image_respect_the_rest(monkeypatch, clock):
    requests = []

    def detail(url, **_):
        requests.append(url)
        return httpx.Response(403, request=httpx.Request("GET", url))

    monkeypatch.setattr(fetch.httpx, "get", detail)
    with pytest.raises(fetch.BlockedError) as caught:
        fetch.fetch_detail(URL, "agent", 2)
    assert caught.value.__cause__.response.status_code == 403
    with pytest.raises(fetch.RestingError):
        fetch.fetch_detail(URL, "agent", 2)
    failure = []
    assert fetch.fetch_image("https://cse.skku.edu/a.png", "agent", failure=failure) is None
    assert failure == ["resting"] and requests == [URL]


def test_5xx_is_still_retried(monkeypatch, clock):
    client = install(monkeypatch, [httpx.Response(503), httpx.Response(200, text="ok")])
    assert get() == "ok" and len(client.urls) == 2


def test_two_connect_timeouts_in_a_row_skip_the_host(monkeypatch, clock):
    timeout = httpx.ConnectTimeout("timed out")
    client = install(monkeypatch, [timeout] * 8 + [httpx.Response(200, text="ok")])
    for _ in range(2):
        with pytest.raises(fetch.FetchError):
            get()
    with pytest.raises(fetch.RestingError):
        get()
    assert len(client.urls) == 8
    assert get(OTHER) == "ok"
    assert_rests(monkeypatch, clock, school_rest.TIMEOUT_SECONDS)


def test_a_response_between_timeouts_resets_the_streak(monkeypatch, clock):
    timeout = httpx.ConnectTimeout("timed out")
    install(monkeypatch, [timeout] * 4 + [httpx.Response(200, text="ok")] + [timeout] * 4
            + [httpx.Response(200, text="ok")])
    with pytest.raises(fetch.FetchError):
        get()
    assert get() == "ok"
    with pytest.raises(fetch.FetchError):
        get()
    assert get() == "ok"


@pytest.mark.parametrize("url", [
    "https://tollgate.skku.edu/list", "https://api.linkareer.com/graphql", "https://example.edu/n",
])
def test_other_sources_keep_their_behaviour(monkeypatch, clock, url):
    client = install(monkeypatch, [httpx.Response(429), httpx.Response(200, text="ok")])
    assert get(url) == "ok" and len(client.urls) == 2
    assert not school_rest.STATE_PATH.exists()


@pytest.mark.parametrize("content", [
    "{broken", "[]", '{"cse.skku.edu": "x"}', '{"cse.skku.edu": 1e999}', '{"cse.skku.edu": NaN}',
])
def test_damaged_state_file_does_not_stop_collection(monkeypatch, clock, content):
    school_rest.STATE_PATH.write_text(content, encoding="utf-8")
    client = install(monkeypatch, [httpx.Response(200, text="ok"), httpx.Response(403)])
    assert get() == "ok"
    with pytest.raises(fetch.BlockedError):
        get()
    assert len(client.urls) == 2
    assert "cse.skku.edu" in json.loads(school_rest.STATE_PATH.read_text(encoding="utf-8"))


def test_unwritable_state_file_only_loses_the_rest_between_runs(monkeypatch, clock, tmp_path):
    blocker = tmp_path / "file"
    blocker.write_text("x")
    monkeypatch.setattr(school_rest, "STATE_PATH", blocker / "state.json")
    client = install(monkeypatch, [httpx.Response(403), httpx.Response(200, text="ok")])
    with pytest.raises(fetch.BlockedError):
        get()
    with pytest.raises(fetch.RestingError):
        get()
    school_rest.reset()
    assert get() == "ok" and len(client.urls) == 2


def test_shared_board_requests_respect_the_rest(monkeypatch, clock):
    school_rest.note_status(URL, 403)
    monkeypatch.setattr(board_probe, "_public_addresses", lambda _: ["8.8.8.8"])
    monkeypatch.setattr(board_probe.socket, "create_connection",
                        lambda *_, **__: pytest.fail("요청하면 안 된다"))
    with pytest.raises(fetch.RestingError):
        board_probe.fetch_shared_page(URL, URL)


def test_login_board_respects_the_rest(monkeypatch, clock):
    seen = []

    def respond(request):
        seen.append(str(request.url))
        return httpx.Response(429)

    monkeypatch.setenv("SKKU_ID", "id")
    monkeypatch.setenv("SKKU_PW", "pw")
    monkeypatch.setattr(skku_login, "_school_host", lambda _: True)
    session = skku_login.Session(transport=httpx.MockTransport(respond))
    with pytest.raises(fetch.BlockedError):
        session.get(URL)
    with pytest.raises(fetch.RestingError):
        session.get(URL)
    assert seen == [URL]


def test_ocr_leaves_images_of_resting_hosts_for_later(clock):
    school_rest.note_status(URL, 403)
    filters = []

    def respond(request):
        filters.append(request.url.params.get("and", ""))
        return httpx.Response(200, json=[])

    store = ocr_collection.OCRStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(respond)
    store.candidate(NOW)
    assert filters == ['(image_url.not.like."https://cse.skku.edu/*")']


BOARDS = [{"id": name, "name": name, "kind": "skku-cms", "url": f"https://cse.skku.edu/{name}.do"}
          for name in ("one", "two")]


def test_skipped_board_is_recorded_as_failed_not_successful(monkeypatch, clock):
    from tests.test_scheduled_collection import MemoryStore

    client = install(monkeypatch, [httpx.Response(429)])
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    store, failures = MemoryStore(), {}
    settings = {"sources": BOARDS, "user_agent": "a", "timeout_seconds": 2}
    assert job.run_collection(settings, store, NOW, failures=failures) == (0, 2)
    assert failures == {"one": "BlockedError", "two": "RestingError"}
    assert store.writes == [] and len(client.urls) == 1


def test_resting_detail_is_not_a_failure_or_an_edit(monkeypatch, clock):
    from tests.test_scheduled_collection import MemoryStore, recheck_row

    store = MemoryStore()
    saved = {**recheck_row(5), "first_seen": NOW.isoformat(), "url": "https://cse.skku.edu/v?articleNo=5"}
    store.rows[saved["id"]] = dict(saved)
    school_rest.note_status(URL, 403)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_detail", lambda *_: pytest.fail("쉬는 호스트는 고르지 않는다"))
    failures = {}
    sources = [{"id": saved["source_id"]}]
    assert job.run_recheck(sources, store, {"user_agent": "a", "timeout_seconds": 2}, NOW,
                           failures=failures) == 0
    assert store.rows[saved["id"]] == saved and failures == {}


def test_detail_resting_mid_run_is_not_counted(monkeypatch, clock):
    from tests.test_scheduled_collection import MemoryStore

    notices = [SimpleNamespace(article_no=n, title="글", category="학사", pinned=False,
                               url=f"https://cse.skku.edu/v?articleNo={n}", posted_on=NOW.date())
               for n in ("1", "2")]
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: notices)
    monkeypatch.setattr(fetch.httpx, "get",
                        lambda url, **_: httpx.Response(429, request=httpx.Request("GET", url)))
    store, failures = MemoryStore(), {}
    settings = {"sources": BOARDS[:1], "user_agent": "a", "timeout_seconds": 2}
    assert job.run_collection(settings, store, NOW, detail_failures=failures) == (2, 0)
    assert failures == {"one": 1}
    assert all("changed_at" not in r or r["changed_at"] is None for r in store.rows.values())
    assert [r["fetched_at"] for r in store.rows.values()] == [None, None]
