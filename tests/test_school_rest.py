"""학교 서버의 거절(429·403·연결 시간 초과)을 지키는지. 실제 요청은 없다."""
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from types import SimpleNamespace

import httpx
import pytest

from skku_notice import board_probe, fetch, login_media, ocr_collection, school_rest, skku_login
from skku_notice import scheduled_collection as job
from skku_notice.model import Notice
from tests.test_scheduled_collection import MemoryStore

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
    (None, 50 * 60),
    ("120", 120),
    ("7200", 7200),
    (format_datetime(NOW + timedelta(seconds=300), usegmt=True), 300),
    ("soon", 50 * 60),
    ("5", 60),
    ("999999", 6 * 3600),
    (format_datetime(NOW - timedelta(seconds=300), usegmt=True), 60),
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
    assert_rests(monkeypatch, clock, 50 * 60)


@pytest.mark.parametrize("status,rests", [(403, False), (429, True)])
def test_detail_rests_the_host_only_on_429(monkeypatch, clock, status, rests):
    monkeypatch.setattr(fetch.httpx, "get",
                        lambda url, **_: httpx.Response(status, request=httpx.Request("GET", url)))
    with pytest.raises(fetch.FetchError) as caught:
        fetch.fetch_detail(URL, "agent", 2)
    assert caught.value.__cause__.response.status_code == status
    assert school_rest.resting(URL) is rests
    failure = []
    if rests:
        assert fetch.fetch_image("https://cse.skku.edu/a.png", "agent", failure=failure) is None
        assert failure == ["resting"]


def test_club_directory_403_does_not_rest_the_host(monkeypatch, clock):
    install(monkeypatch, [httpx.Response(403)])
    with pytest.raises(fetch.FetchError):
        fetch.fetch_list(URL, "agent", 2, board=False)
    assert not school_rest.resting(URL)


def test_shared_board_403_does_not_rest_the_host(monkeypatch, clock):
    assert school_rest.note_status(URL, 403) is False
    assert not school_rest.resting(URL)


@pytest.mark.parametrize("status,board_rests", [(403, True), (429, True)])
def test_login_board_list_refusal(monkeypatch, clock, status, board_rests):
    monkeypatch.setattr(skku_login, "_school_host", lambda _: True)
    monkeypatch.setenv("SKKU_ID", "id")
    monkeypatch.setenv("SKKU_PW", "pw")
    session = skku_login.Session(transport=httpx.MockTransport(lambda _: httpx.Response(status)))
    monkeypatch.setattr(fetch, "_login_session_for", lambda _: session)
    with pytest.raises(fetch.BlockedError):
        fetch.fetch_list(URL, "agent", 2)
    assert school_rest.resting(URL) is board_rests


@pytest.mark.parametrize("host", ["cse.skku.edu", skku_login.LOGIN_HOST])
def test_login_item_403_does_not_rest_and_never_sends_credentials(monkeypatch, clock, host):
    seen = []

    def respond(request):
        seen.append(request.method)
        if host == skku_login.LOGIN_HOST and request.url.host != host:
            return httpx.Response(302, headers={"Location": f"https://{host}/login"})
        return httpx.Response(403)

    monkeypatch.setattr(skku_login, "_school_host", lambda _: True)
    monkeypatch.setenv("SKKU_ID", "id")
    monkeypatch.setenv("SKKU_PW", "pw")
    session = skku_login.Session(transport=httpx.MockTransport(respond))
    with pytest.raises(fetch.BlockedError):
        session.get(URL)
    assert not school_rest.resting(URL) and not school_rest.resting(f"https://{host}/login")
    assert "POST" not in seen


def test_5xx_is_still_retried(monkeypatch, clock):
    client = install(monkeypatch, [httpx.Response(503), httpx.Response(200, text="ok")])
    assert get() == "ok" and len(client.urls) == 2


def test_two_connect_timeouts_in_a_row_skip_the_host(monkeypatch, clock):
    timeout = httpx.ConnectTimeout("timed out")
    client = install(monkeypatch, [timeout] * 4 + [httpx.Response(200, text="ok")])
    for _ in range(2):
        with pytest.raises(fetch.FetchError):
            get()
    with pytest.raises(fetch.RestingError):
        get()
    assert len(client.urls) == 4
    assert get(OTHER) == "ok"
    assert_rests(monkeypatch, clock, school_rest.TIMEOUT_SECONDS)


def test_a_response_between_timeouts_resets_the_streak(monkeypatch, clock):
    timeout = httpx.ConnectTimeout("timed out")
    install(monkeypatch, [timeout] * 2 + [httpx.Response(200, text="ok")] + [timeout] * 2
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
    school_rest.note_status(URL, 429)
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
    school_rest.note_status(URL, 429)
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
SETTINGS = {"sources": BOARDS, "user_agent": "a", "timeout_seconds": 2}


def listed(*numbers, title="글"):
    return [Notice("one", n, title, "학사", f"https://cse.skku.edu/v?articleNo={n}", NOW.date(), False)
            for n in numbers]


def test_resting_board_is_neither_success_nor_failure(monkeypatch, clock):
    client = install(monkeypatch, [httpx.Response(429)])
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    store, failures, rested = MemoryStore(), {}, []
    assert job.run_collection(SETTINGS, store, NOW, failures=failures, rested=rested) == (0, 1)
    assert failures == {"one": "BlockedError"} and rested == ["two"]
    assert store.writes == [] and len(client.urls) == 1


def test_resting_resting_job_board_outside_the_school_boards(monkeypatch, clock):
    school_rest.note_status(URL, 429)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    settings = {**SETTINGS, "sources": [{"id": "career", "name": "c", "external": True,
                                         "kind": "skku-career-intern", "url": URL}]}
    failures, rested = {}, []
    assert job.run_external_collection(settings, MemoryStore(), NOW, failures=failures,
                                       rested=rested) == (0, 0)
    assert failures == {} and rested == ["career"]


def test_one_forbidden_article_does_not_block_other_boards(monkeypatch, clock):
    seen = []

    def detail(url, **_):
        seen.append(url)
        status = 403 if url.endswith("=1") else 200
        return httpx.Response(status, text="html", request=httpx.Request("GET", url))

    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda url, *_: url)
    monkeypatch.setattr(job, "parse_list", lambda _, source_id, *__: [
        replace(n, source_id=source_id) for n in listed("1" if source_id == "one" else "2")])
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    monkeypatch.setattr(fetch.httpx, "get", detail)
    store = MemoryStore()
    assert job.run_collection(SETTINGS, store, NOW) == (2, 0)
    assert store.rows["two/2"]["body"] == "본문" and len(seen) == 2
    assert store.rows["one/1"]["fetched_at"] is None   # 거절된 글은 기존처럼 저장하고 다시 시도한다


def test_new_notices_of_a_resting_host_wait_without_using_the_budget(monkeypatch, clock):
    """429 뒤의 새 글은 제목만으로 판정·알림이 가지 않게 본문을 받을 때까지 저장하지 않는다."""
    seen = []

    def detail(url, **_):
        seen.append(url)
        return httpx.Response(429, request=httpx.Request("GET", url))

    other = {"id": "other", "name": "o", "kind": "skku-cms", "url": "https://sw.skku.edu/n.do"}
    monkeypatch.setattr(job, "DETAIL_BUDGET", 2)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda url, *_: url)
    monkeypatch.setattr(job, "parse_list", lambda _, source_id, *__: (
        listed("1", "2", "3") if source_id == "one"
        else [replace(listed("9")[0], source_id="other", url="https://sw.skku.edu/v?articleNo=9")]))
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="", attachments=(), images=()))
    monkeypatch.setattr(fetch.httpx, "get", lambda url, **k: (
        httpx.Response(200, text="h", request=httpx.Request("GET", url))
        if "sw.skku" in url else detail(url)))
    store, failures = MemoryStore(), {}
    settings = {**SETTINGS, "sources": [BOARDS[0], other]}
    assert job.run_collection(settings, store, NOW, detail_failures=failures) == (4, 0)
    assert failures == {"one": 1} and len(seen) == 1
    assert list(store.rows) == ["other/9"] and store.rows["other/9"]["body"] == "본문"


def test_retitled_notice_of_a_resting_host_keeps_its_body(monkeypatch, clock):
    store = MemoryStore()
    old = {"id": "one/1", "source_id": "one", "article_no": "1", "title": "옛 제목", "body": "보관",
           "fetched_at": NOW.isoformat(), "first_seen": NOW.isoformat(), "category": "학사",
           "url": "https://cse.skku.edu/v?articleNo=1", "posted_on": NOW.date().isoformat(), "pinned": False}
    store.rows["one/1"] = dict(old)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda url, *_: url)
    # 목록을 받은 뒤에 쉬기 시작한다.
    monkeypatch.setattr(job, "parse_list", lambda *_: school_rest.note_status(URL, 429) and listed("1"))
    monkeypatch.setattr(job, "fetch_detail", lambda *_: pytest.fail("요청하면 안 된다"))
    assert job.run_collection({**SETTINGS, "sources": BOARDS[:1]}, store, NOW) == (1, 0)
    row = store.rows["one/1"]
    assert (row["body"], row["fetched_at"], row["change_kind"]) == ("보관", None, "제목")


class ImageStore:
    def __init__(self):
        self.attempts = []

    def discover(self, **_):
        pass

    def candidate(self, _):
        return {"notice_id": "sce-notice/1", "image_url": "https://sce.skku.edu/a.png",
                "last_attempt_at": "before", "status": "pending"}

    def current_image(self, *_):
        return True

    def start_attempt(self, *_):
        self.attempts.append("start")

    def defer_attempt(self, *args):
        self.attempts.append(args[-1])

    def mark(self, *_, **__):
        pytest.fail("실패 시도를 남기면 안 된다")


def test_ocr_skips_login_images_while_the_login_host_rests(monkeypatch, clock):
    school_rest.note_status(f"https://{skku_login.LOGIN_HOST}/", 429)
    monkeypatch.setattr(ocr_collection, "_auth_hosts", lambda: {"sce.skku.edu"})
    filters = []

    def respond(request):
        filters.append(request.url.params.get("and", ""))
        return httpx.Response(200, json=[])

    store = ocr_collection.OCRStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(respond)
    store.candidate(NOW)
    assert 'image_url.not.like."https://sce.skku.edu/*"' in filters[0]


def test_ocr_restores_the_attempt_when_login_starts_resting(monkeypatch, clock):
    monkeypatch.setattr(ocr_collection, "_auth_hosts", lambda: {"sce.skku.edu"})

    def refused(*_, failure=None, **__):
        school_rest.note_status(f"https://{skku_login.LOGIN_HOST}/", 429)
        failure.append("network")

    monkeypatch.setattr(ocr_collection, "fetch_image", refused)
    store = ImageStore()
    assert ocr_collection.run_one(store, "a", NOW) == "deferred"
    assert store.attempts == ["start", "before"]


def timing_out(monkeypatch):
    """모든 연결이 시간 초과인 상황. 요청한 주소와 제한 시간을 남긴다."""
    seen, limits = [], []

    class Down(Client):
        def get(self, url):
            seen.append(url)
            raise httpx.ConnectTimeout("timed out")

    monkeypatch.setattr(fetch.httpx, "Client", lambda **kw: limits.append(kw["timeout"]) or Down([]))
    return seen, limits


def test_school_connect_is_tried_twice_with_a_short_connect_timeout(monkeypatch, clock):
    seen, limits = timing_out(monkeypatch)
    with pytest.raises(fetch.FetchError):
        fetch.fetch_list(URL, "agent", 20)
    assert len(seen) == 2
    assert (limits[0].connect, limits[0].read) == (10, 20)


def test_three_school_hosts_timing_out_rest_the_whole_school(monkeypatch, clock):
    seen, _ = timing_out(monkeypatch)
    for name in ("a", "b", "c"):
        with pytest.raises(fetch.FetchError):
            get(f"https://{name}.skku.edu/n.do")
    school_rest.reset()   # 다른 실행·OCR도 상태 파일로 안다
    with pytest.raises(fetch.RestingError):
        get("https://d.skku.edu/n.do")
    assert len(seen) == 6
    assert not school_rest.resting("https://tollgate.skku.edu/list")
    assert not school_rest.resting("https://aibootcamp-skku.co.kr/news")
    assert not school_rest.resting("https://api.linkareer.com/graphql")
    clock[0] += school_rest.TIMEOUT_SECONDS + 1
    assert not school_rest.resting("https://d.skku.edu/n.do")


def test_an_answer_or_the_same_page_does_not_add_up_to_a_school_outage(clock):
    for url in ("https://a.skku.edu/", "https://b.skku.edu/"):
        school_rest.note_connect_timeout(url)
    school_rest.note_status("https://e.skku.edu/", 200)
    for url in ("https://c.skku.edu/", "https://d.skku.edu/", "https://d.skku.edu/"):
        school_rest.note_connect_timeout(url)
    assert not school_rest.resting("https://f.skku.edu/")
    school_rest.note_connect_timeout("https://g.skku.edu/")
    assert school_rest.resting("https://f.skku.edu/")


def rest_school():
    for name in ("a", "b", "c"):
        school_rest.note_connect_timeout(f"https://{name}.skku.edu/")


def test_resting_school_boards_are_skipped_without_waiting(monkeypatch, clock):
    rest_school()
    monkeypatch.setattr(job.time, "sleep", lambda _: pytest.fail("기다리지 않는다"))
    monkeypatch.setattr(job, "fetch_list", lambda *_: pytest.fail("요청하지 않는다"))
    rested = []
    assert job.run_collection(SETTINGS, MemoryStore(), NOW, rested=rested) == (0, 0)
    assert rested == ["one", "two"]


def test_media_mirror_skips_a_resting_school(monkeypatch, clock):
    rest_school()
    monkeypatch.setattr(skku_login, "shared_session", lambda: pytest.fail("세션을 만들지 않는다"))
    login_media.mirror_collected_media(SimpleNamespace(), [{"id": "sce", "auth": "skku-login", "url": URL}])


def test_ocr_leaves_school_images_but_not_tollgate(clock):
    rest_school()
    filters = []

    def respond(request):
        filters.append(request.url.params.get("and", ""))
        return httpx.Response(200, json=[])

    store = ocr_collection.OCRStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(respond)
    store.candidate(NOW)
    assert ('or(image_url.not.like."https://*.skku.edu/*",image_url.like."https://tollgate.skku.edu/*")'
            in filters[0])
    assert ocr_collection.image_resting("https://z.skku.edu/a.png")
    assert not ocr_collection.image_resting("https://tollgate.skku.edu/a.png")


def test_outside_sources_run_before_school_boards(monkeypatch, tmp_path):
    order = []

    class Store(MemoryStore):
        restricted = False

        def __init__(self, *_):
            super().__init__()

        def __getattr__(self, name):
            return lambda *a, **k: order.append("requests") if name == "process_board_requests" else []

        def purge_expired(self):
            return {"notices": 0}

    monkeypatch.setattr(job, "NoticeStore", Store)
    monkeypatch.setattr(job, "record_ops", lambda *_: None)
    monkeypatch.setattr(job, "register_catalog", lambda *_: None)
    monkeypatch.setattr(job, "recently_collected", lambda *_, **__: False)
    monkeypatch.setattr(job, "cleanup_club_media", lambda *_: 0)
    for name, result in (("run_external_collection", (0, 0)), ("run_club_collection", 0),
                         ("run_collection", (0, 0))):
        monkeypatch.setattr(job, name, lambda *a, _n=name, _r=result, **k: order.append(_n) or _r)
    assert job.main([]) == 0
    assert order == ["run_external_collection", "run_club_collection", "requests", "run_collection"]


def down(*_, **__):
    raise httpx.ConnectTimeout("timed out")


def login_session(monkeypatch, respond):
    monkeypatch.setattr(skku_login, "_school_host", lambda _: True)
    monkeypatch.setenv("SKKU_ID", "id")
    monkeypatch.setenv("SKKU_PW", "pw")
    return skku_login.Session(transport=httpx.MockTransport(respond))


def test_only_board_lists_count_connect_timeouts(monkeypatch, clock):
    """누구나 넣을 수 있는 주소(본문·그림·첨부·게시판 요청)로는 학교 수집을 멈출 수 없다."""
    hosts = [f"https://{name}.skku.edu" for name in "abc"]
    session = login_session(monkeypatch, down)   # Client를 바꾸기 전에 만든다
    timing_out(monkeypatch)
    monkeypatch.setattr(fetch.httpx, "get", down)
    monkeypatch.setattr(board_probe, "_public_addresses", lambda _: ["8.8.8.8"])
    monkeypatch.setattr(board_probe.socket, "create_connection",
                        lambda *_, **__: (_ for _ in ()).throw(TimeoutError()))
    media = login_media.MediaSession(session, {f"{n}.skku.edu" for n in "abc"})
    for host in hosts:
        with pytest.raises(fetch.FetchError):
            fetch.fetch_detail(f"{host}/v.do", "agent", 2)
        with pytest.raises(fetch.FetchError):
            fetch.fetch_list(f"{host}/club.do", "agent", 2, board=False)
        with pytest.raises(board_probe.BoardProbeError):
            board_probe.fetch_shared_page(f"{host}/n.do", f"{host}/n.do")
        with pytest.raises(fetch.FetchError):
            session.get(f"{host}/v.do")
        with pytest.raises(httpx.TimeoutException):
            session.get_bytes(f"{host}/a.png")
        with pytest.raises(httpx.ConnectTimeout):
            media.get_file_bytes(f"{host}/a.pdf", "pdf")
    assert school_rest.resting_hosts() == []


def test_images_do_not_count_connect_timeouts(monkeypatch, clock):
    class Stream(Client):
        def stream(self, *_):
            down()

    monkeypatch.setattr(fetch.httpx, "Client", lambda **_: Stream([]))
    for name in "abc":
        assert fetch.fetch_image(f"https://{name}.skku.edu/a.png", "agent") is None
    assert school_rest.resting_hosts() == []


def test_login_board_lists_count_connect_timeouts(monkeypatch, clock):
    session = login_session(monkeypatch, down)
    monkeypatch.setattr(fetch, "_login_session_for", lambda _: session)
    for name in "abc":
        with pytest.raises(fetch.FetchError):
            fetch.fetch_list(f"https://{name}.skku.edu/n.do", "agent", 2)
    assert school_rest.resting("https://z.skku.edu/")


def test_login_server_timeout_does_not_count_for_the_board(monkeypatch, clock):
    def respond(request):
        if request.url.host == skku_login.LOGIN_HOST:
            down()
        return httpx.Response(302, headers={"Location": f"https://{skku_login.LOGIN_HOST}/login"})

    session = login_session(monkeypatch, respond)
    monkeypatch.setattr(fetch, "_login_session_for", lambda _: session)
    for name in "abc":
        with pytest.raises(fetch.FetchError):
            fetch.fetch_list(f"https://{name}.skku.edu/n.do", "agent", 2)
    assert school_rest.resting_hosts() == []


def test_seoul_503_recovers_next_round_but_repeated_outage_backs_off(clock, monkeypatch):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    monkeypatch.setattr(school_rest.school_gateway, "enabled", lambda: True)
    urls = [f"https://{host}.skku.edu/list" for host in ("enc", "biotech", "english")]

    def outage():
        for url in urls:
            school_rest.note_status(url, 503)
            school_rest.note_list_unavailable(url)
        school_rest.reset()
        assert school_rest.resting(urls[0])

    outage()
    clock[0] += 14 * 60
    assert school_rest.resting(urls[0])
    clock[0] += 15 * 60
    assert school_rest.resting_hosts() == []
    assert not school_rest.resting(urls[0])
    outage()
    clock[0] += 30 * 60
    assert school_rest.resting(urls[0])
    clock[0] += 91 * 60
    outage()
    clock[0] += 29 * 60
    assert not school_rest.resting(urls[0])


def test_seoul_503_keeps_explicit_wait(clock, monkeypatch):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    monkeypatch.setattr(school_rest.school_gateway, "enabled", lambda: True)
    for host in ("enc", "biotech", "english"):
        url = f"https://{host}.skku.edu/list"
        school_rest.note_status(url, 503, "5400")
        school_rest.note_list_unavailable(url)
    school_rest.reset()
    clock[0] += 70 * 60
    assert school_rest.resting(url)


def test_seoul_503_does_not_extend_unrelated_host_wait_to_entire_school(clock, monkeypatch):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    monkeypatch.setattr(school_rest.school_gateway, "enabled", lambda: True)
    other = "https://other.skku.edu/list"
    school_rest.note_status(other, 429, "5400")
    for host in ("enc", "biotech", "english"):
        school_rest.note_list_unavailable(f"https://{host}.skku.edu/list")
    school_rest.reset()
    clock[0] += 29 * 60
    assert school_rest.resting(other)
    assert not school_rest.resting("https://enc.skku.edu/list")
