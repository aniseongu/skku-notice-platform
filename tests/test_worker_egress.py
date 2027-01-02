"""서버 워커가 후보를 고를 때 본문을 내려받지 않는지(읽기 전송량), 그리고 결과가 그대로인지 확인한다."""
import json
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from skku_notice import byok_judge as judge_job
from skku_notice import ocr_collection as ocr_job
from skku_notice import scheduled_collection as job
from skku_notice.canvas_worker import CanvasStore
from skku_notice.gcal_worker import GcalStore
from skku_notice.push_collection import PushStore

URL, KEY = "https://example.supabase.co", "sb_secret_test"
NOW = datetime(2026, 12, 17, 3, 0, tzinfo=UTC)


def wire(store, handler):
    store.client._transport = httpx.MockTransport(handler)
    return store


@pytest.mark.parametrize("cls", [job.NoticeStore, ocr_job.OCRStore, PushStore, judge_job.JudgeStore,
                                 CanvasStore, GcalStore])
@pytest.mark.parametrize("origin", [URL, "http://127.0.0.1:8000"])
def test_worker_store_origins(cls, origin):
    requests = []
    store = cls(origin, KEY)
    try:
        store.client._transport = httpx.MockTransport(
            lambda request: requests.append(request) or httpx.Response(200, json=[]))
        assert store.source("school") is None
        assert str(requests[0].url).startswith(f"{origin}/rest/v1/platform_sources?")
        assert requests[0].headers["apikey"] == KEY
        assert "authorization" not in requests[0].headers
        assert store.storage_available == (origin == URL)
    finally:
        store.close()


@pytest.mark.parametrize("url", [
    "http://localhost:8000", "http://127.0.0.2:8000", "http://127.0.0.1:8001",
    "http://127.0.0.1", "http://127.0.0.1:8000/", "http://example.supabase.co",
    "http://127.0.0.1:8000?x=1", "http://127.0.0.1:8000#x",
    "http://user@127.0.0.1:8000", "http://127.0.0.1:8000/rest/v1",
    "http://127.0.0.1:8000.evil.example", " https://example.com",
    "https://127.0.0.1:8000", "https://example.supabase.co:8000",
])
def test_worker_rejects_unapproved_origin(url):
    with pytest.raises(ValueError):
        job.NoticeStore(url, KEY)


def test_local_store_rejects_non_secret_key():
    with pytest.raises(ValueError):
        job.NoticeStore("http://127.0.0.1:8000", "sb_publishable_test")


def select_of(request):
    return request.url.params.get("select", "")


def test_notices_reads_light_columns_and_bodies_only_for_rewritten_rows():
    seen = []

    def respond(request):
        seen.append((request.url.path, select_of(request)))
        if select_of(request).startswith("id,body"):
            return httpx.Response(200, json=[{"id": "b/1", "body": "본문", "body_html": "<p>x</p>",
                                              "attachments": [{"name": "a"}], "images": ["i"]}])
        return httpx.Response(200, json=[{"id": "b/1", "title": "t"}, {"id": "b/2", "title": "u"}])

    store = wire(job.NoticeStore(URL, KEY), respond)
    previous = store.notices("b", ["1", "2"])
    assert set(previous) == {"b/1", "b/2"}
    light = seen[0][1]
    assert "body" not in light and "images" not in light and "attachments" not in light and light != "*"
    rows = [{"id": "b/1", "body": None, "images": []}, {"id": "b/2", "body": None, "images": []},
            {"id": "b/3", "body": None, "images": []}, {"id": "b/4", "body": "새 본문", "images": []}]
    job.fill_bodies(store, rows, previous, skip={"b/2"})
    assert rows[0]["body"] == "본문" and rows[0]["attachments"] == [{"name": "a"}]
    assert rows[0]["images"] == ["i"]
    assert rows[1]["body"] is None          # 이번 실행에서 새 본문을 받은 글은 읽지 않는다
    assert rows[2]["body"] is None          # 처음 보는 글에는 읽을 본문이 없다
    assert rows[3]["body"] == "새 본문"
    heavy = [s for s in seen if s[1].startswith("id,body")]
    assert len(heavy) == 1                  # 본문 조회는 한 번, 다시 쓸 글(b/1)만


def test_unchanged_listing_does_not_read_or_rewrite_bodies(monkeypatch):
    """목록이 그대로이면 학교 게시판은 본문을 읽지도 쓰지도 않는다."""
    from skku_notice.model import Notice

    reads, writes = [], []

    def respond(request):
        if request.method == "GET" and request.url.path.endswith("platform_notices"):
            reads.append(select_of(request))
            return httpx.Response(200, json=[{
                "id": "b/1", "source_id": "b", "article_no": "1", "title": "공지", "category": "일반",
                "url": "https://www.skku.edu/1", "posted_on": "2026-12-01", "pinned": False, "deadline": None,
                "first_seen": "2026-12-01T00:00:00+09:00", "fetched_at": "2026-12-01T00:00:00+09:00",
                "changed_at": None, "change_kind": None, "previous_title": None}])
        if request.method == "GET":
            return httpx.Response(200, json=[{"id": "b", "last_success_at": None}])
        writes.append(request.url.path)
        return httpx.Response(201)

    store = wire(job.NoticeStore(URL, KEY), respond)
    monkeypatch.setattr(job, "fetch_list", lambda *a, **k: "")
    monkeypatch.setattr(job, "parse_list", lambda *a, **k: [Notice(
        source_id="b", article_no="1", title="공지", category="일반", url="https://www.skku.edu/1",
        posted_on=datetime(2026, 12, 1).date(), pinned=False)])
    monkeypatch.setattr(job.time, "sleep", lambda *_: None)
    settings = {"sources": [{"id": "b", "name": "B", "url": "https://www.skku.edu/b", "kind": "skku-cms"}],
                "user_agent": "t", "timeout_seconds": 5}
    job.run_collection(settings, store, NOW)
    assert all("body" not in r for r in reads)
    assert not any(p.endswith("platform_notices") for p in writes)   # 바뀐 것이 없으면 쓰지도 않는다


def test_recheck_pool_uses_light_columns_and_db_importance():
    calls = []

    def respond(request):
        calls.append((request.method, request.url.path, select_of(request)))
        path = request.url.path
        if path.endswith("rpc/recheck_important_ids"):
            return httpx.Response(200, json=["s/1"])
        if path.endswith("rpc/recheck_important_due"):
            return httpx.Response(200, json=["s/9", "s/1"])
        if path.endswith("platform_notices") and request.url.params.get("id", "").startswith("in."):
            return httpx.Response(200, json=[{"id": "s/9", "source_id": "s"}])
        recent = request.url.params.get("first_seen")
        return httpx.Response(200, json=[{"id": "s/1", "source_id": "s"}] if recent else [])

    store = wire(job.NoticeStore(URL, KEY), respond)
    rows, important = store.recheck_pool(["s"], NOW)
    assert important == {"s/1", "s/9"}
    assert {r["id"] for r in rows} == {"s/1", "s/9"}
    notice_selects = [c[2] for c in calls if c[1].endswith("platform_notices")]
    assert notice_selects and all("body" not in s and "images" not in s for s in notice_selects)
    # 저장·판정 표 전체(예전 5000건 조회)는 읽지 않는다.
    assert not any(c[1].endswith(("user_notice_states", "user_notice_judgments")) for c in calls)


def test_recheck_pool_falls_back_when_functions_are_missing():
    def respond(request):
        path = request.url.path
        if "/rpc/" in path:
            return httpx.Response(404, json={})
        if path.endswith("user_notice_states"):
            return httpx.Response(200, json=[{"notice_id": "s/7"}])
        if path.endswith("user_notice_judgments"):
            return httpx.Response(200, json=[])
        if "id" in request.url.params:
            return httpx.Response(200, json=[{"id": "s/7", "source_id": "s"}])
        return httpx.Response(200, json=[])

    rows, important = wire(job.NoticeStore(URL, KEY), respond).recheck_pool(["s"], NOW)
    assert important == {"s/7"} and [r["id"] for r in rows] == ["s/7"]


def test_run_recheck_reads_bodies_only_for_the_chosen_rows(monkeypatch):
    class Store:
        def __init__(self):
            self.loaded, self.updates = [], []

        def recheck_pool(self, source_ids, now):
            rows = [{"id": f"s/{i}", "source_id": "s", "url": f"https://www.skku.edu/{i}", "pinned": False,
                     "deadline": None, "first_seen": (NOW - timedelta(hours=10 + i)).isoformat(),
                     "fetched_at": (NOW - timedelta(hours=10 + i)).isoformat()} for i in range(1, 8)]
            return rows, set()

        def notice_bodies(self, ids):
            self.loaded.append(list(ids))
            return {i: {"body": "같은 본문", "body_html": "<p>같은 본문</p>", "attachments": [], "images": []}
                    for i in ids}

        def update_recheck(self, row, values):
            self.updates.append((row["id"], values))
            return True

    detail = type("D", (), {"body_text": "같은 본문", "body_html": "<p>같은 본문</p>",
                            "attachments": [], "images": []})()
    monkeypatch.setattr(job, "fetch_detail", lambda *a, **k: "<html/>")
    monkeypatch.setattr(job, "parse_detail", lambda *a, **k: detail)
    monkeypatch.setattr(job.time, "sleep", lambda *_: None)
    store = Store()
    settings = {"user_agent": "t", "timeout_seconds": 5}
    done = job.run_recheck([{"id": "s", "name": "S", "url": "https://www.skku.edu/s"}], store, settings, NOW)
    assert done == job.RECHECK_PER_RUN
    assert len(store.loaded) == 1 and len(store.loaded[0]) == job.RECHECK_PER_RUN   # 후보 7건 중 고른 3건만
    assert all("changed_at" not in values for _, values in store.updates)   # 같은 본문은 수정됨이 아니다


def test_source_rows_are_cached_until_a_write():
    gets = []

    def respond(request):
        if request.method == "GET":
            gets.append(request.url.params["id"])
            return httpx.Response(200, json=[{"id": "b", "last_success_at": "x"}])
        return httpx.Response(201)

    store = wire(job.NoticeStore(URL, KEY), respond)
    store.source("b")
    store.source("b")
    assert gets == ["eq.b"]
    store.upsert("platform_sources", [{"id": "b"}])
    store.source("b")
    assert gets == ["eq.b", "eq.b"]


def test_subscribed_source_ids_uses_the_db_function_and_falls_back():
    def respond(request):
        path = request.url.path
        if path.endswith("rpc/dormant_user_snapshot"):
            return httpx.Response(200, json=["u-dormant"])
        if path.endswith("rpc/subscribed_source_ids"):
            assert json.loads(request.content) == {"p_dormant_users": ["u-dormant"]}
            return httpx.Response(200, json=["a", "b"])
        raise AssertionError(path)

    assert wire(job.NoticeStore(URL, KEY), respond).subscribed_source_ids() == {"a", "b"}

    def legacy(request):
        path = request.url.path
        if path.endswith("rpc/dormant_user_snapshot"):
            return httpx.Response(200, json=["u2"])
        if path.endswith("rpc/subscribed_source_ids"):
            return httpx.Response(404, json={})
        rows = [{"user_id": "u1", "source_id": "a"}, {"user_id": "u2", "source_id": "b"}]
        return httpx.Response(200, json=rows if request.url.params["offset"] == "0" else [])

    assert wire(job.NoticeStore(URL, KEY), legacy).subscribed_source_ids() == {"a"}


# ---- OCR 후보 찾기 ----

def ocr_store(handler):
    return wire(ocr_job.OCRStore(URL, KEY), handler)


def test_ocr_discover_reads_bodies_only_for_readable_internship_posts():
    posted, body_reads, dup_calls = [], [], []

    def respond(request):
        path = request.url.path
        if path.endswith("rpc/ocr_discover_notices"):
            return httpx.Response(200, json=[
                {"id": "school/1", "source_id": "school", "title": "공지", "images": ["https://www.skku.edu/a.png"],
                 "first_seen": "t", "readable": False},
                {"id": "school/2", "source_id": "school", "title": "장학 안내", "images": ["https://www.skku.edu/b.png"],
                 "first_seen": "t", "readable": True},
                {"id": "ext/3", "source_id": "ext", "title": "개발 인턴", "images": ["https://www.skku.edu/c.png"],
                 "first_seen": "t", "readable": True},
                {"id": "school/4", "source_id": "school", "title": "중복 공지", "images": ["https://www.skku.edu/d.png"],
                 "first_seen": "t", "readable": False}])
        if path.endswith("platform_sources"):
            return httpx.Response(200, json=[{"id": "ext"}])
        if path.endswith("platform_notices"):
            body_reads.append(request.url.params["id"])
            return httpx.Response(200, json=[{"id": "ext/3", "body": "회사 소개 " * 3}])
        if path.endswith("rpc/dup_losers"):
            dup_calls.append(json.loads(request.content)["p_ids"])
            return httpx.Response(200, json=["ext/3"])
        if path.endswith("platform_notice_images"):
            posted.append(json.loads(request.content))
            return httpx.Response(201)
        raise AssertionError(path)

    store = ocr_store(respond)
    store.discover()
    assert body_reads == ['in.("ext/3")']                  # 본문은 읽을 글자 있는 인턴 공고 한 건만
    assert dup_calls == [["ext/3"]]                        # 읽을 글자가 있는 후보만, 한 번에 묻는다
    urls = sorted(r["image_url"] for r in posted[0])
    assert urls == ["https://www.skku.edu/a.png", "https://www.skku.edu/d.png"]   # ext/3은 사본이라 건너뜀


def test_duplicate_losers_fall_back_to_per_notice_calls():
    def respond(request):
        path = request.url.path
        if path.endswith("rpc/dup_losers"):
            return httpx.Response(404, json={})
        return httpx.Response(200, json=json.loads(request.content)["p_id"] == "a/2")

    assert ocr_store(respond).duplicate_losers(["a/1", "a/2"]) == {"a/2"}


def test_external_source_ids_are_read_once_per_run():
    gets = []

    def respond(request):
        gets.append(1)
        return httpx.Response(200, json=[{"id": "ext"}])

    store = ocr_store(respond)
    assert store.external_source_ids() == store.external_source_ids() == {"ext"}
    assert len(gets) == 1


# ---- 판정 워커: 같은 사용자의 키·프로필을 실행당 한 번만 ----

def test_judge_store_memoizes_keys_and_drops_them_after_an_update():
    gets = []

    def respond(request):
        if request.method == "GET":
            gets.append(request.url.path)
            return httpx.Response(200, json=[{"ciphertext": "c", "used_today": len(gets)}])
        return httpx.Response(204)

    store = wire(judge_job.JudgeStore(URL, KEY), respond)
    first = store.key_for("u1")
    assert store.key_for("u1") is first and len(gets) == 1
    store.ai_keys_for("u1")
    store.ai_keys_for("u1")
    assert len(gets) == 2
    store.update_key("u1", {"used_today": 5})        # 고치면 다시 읽는다(한도 계산이 어긋나지 않게)
    store.update_ai_key("u1", "groq", {"used_today": 5})
    store.key_for("u1")
    store.ai_keys_for("u1")
    assert len(gets) == 4


# ---- Supabase 요금제 제한(402) ----

def test_402_latches_the_store_and_stops_sending_requests(capsys):
    sent = []

    def respond(request):
        sent.append(request.url.path)
        return httpx.Response(402, json={"message": "restricted"})

    store = wire(job.NoticeStore(URL, KEY), respond)
    with pytest.raises(job.SupabaseRestricted):
        store.source("a")
    for _ in range(5):
        with pytest.raises(job.StoreError):          # 이후는 네트워크 없이 바로 실패한다
            store.source("b")
    assert len(sent) == 1 and store.restricted
    assert capsys.readouterr().out.count("Supabase 요금제 제한(402)") == 1   # 한 줄만


def test_collection_stops_after_402_without_reading_more_boards(monkeypatch):
    reads = []
    from skku_notice.model import Notice

    monkeypatch.setattr(job, "fetch_list", lambda *a, **k: reads.append(1) or "")
    monkeypatch.setattr(job, "parse_list", lambda *a, **k: [Notice(
        source_id="b", article_no="1", title="공지", category="일반", url="https://www.skku.edu/1",
        posted_on=datetime(2026, 12, 1).date(), pinned=False)])
    monkeypatch.setattr(job.time, "sleep", lambda *_: None)
    store = wire(job.NoticeStore(URL, KEY), lambda request: httpx.Response(402))
    settings = {"sources": [{"id": f"b{i}", "name": "B", "url": "https://www.skku.edu/b", "kind": "skku-cms"}
                            for i in range(4)], "user_agent": "t", "timeout_seconds": 5}
    total, failed = job.run_collection(settings, store, NOW)
    assert len(reads) == 1 and failed == 1
    assert store.restricted


def _force_402(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", URL)
    monkeypatch.setenv("SUPABASE_SECRET_KEY", KEY)
    monkeypatch.setenv("BYOK_MASTER_KEY", "x")
    real = httpx.Client
    monkeypatch.setattr(job.httpx, "Client", lambda **kw: real(
        transport=httpx.MockTransport(lambda request: httpx.Response(402)), **kw))


def test_workers_exit_with_tempfail_on_402(monkeypatch, capsys):
    """402는 실패(75)로 끝나 OnSuccess 연쇄가 멈추고, 안내는 한 줄만 남는다."""
    _force_402(monkeypatch)
    assert judge_job.main() == 75
    assert ocr_job.main() == 75
    assert job.main([]) == 75
    assert capsys.readouterr().out.count("Supabase 요금제 제한(402)") == 3   # 워커마다 한 줄


def test_canvas_and_calendar_workers_report_402_as_a_restriction_not_a_setup_error(monkeypatch, capsys):
    from skku_notice import canvas_worker, gcal_worker

    _force_402(monkeypatch)
    monkeypatch.setenv("GOOGLE_CLIENT_ID", "x")
    monkeypatch.setenv("GOOGLE_CLIENT_SECRET", "x")
    assert canvas_worker.main() == 75
    assert gcal_worker.main() == 75
    out = capsys.readouterr().out
    assert out.count("Supabase 요금제 제한(402)") == 2
    assert "configuration or store error" not in out


def test_hourly_timer_leaves_room_for_the_run_that_records_success_late():
    """성공 시각이 실행 끝에 늦게 찍혀도 다음 정각 수집이 외부 공고를 건너뛰지 않는다."""
    from pathlib import Path

    from skku_notice import school_rest

    infra = Path(__file__).parents[1] / "infra/oracle"
    assert "OnCalendar=*-*-* *:00:00" in (infra / "skku-notice-crawl.timer").read_text()
    assert job.EXTERNAL_INTERVAL <= timedelta(minutes=45)
    assert school_rest.REFUSED_SECONDS <= 50 * 60


def _hit(store):
    try:
        store.source("a")
    except job.StoreError:
        pass


def test_push_worker_exits_with_tempfail_on_402(monkeypatch, capsys):
    from py_vapid import Vapid

    from skku_notice import push_collection as push_job

    _force_402(monkeypatch)
    vapid = Vapid()
    vapid.generate_keys()
    monkeypatch.setenv("VAPID_PRIVATE_KEY", vapid.private_pem().decode().replace("\n", "\n"))
    monkeypatch.setenv("VAPID_SUBJECT", "mailto:a@example.com")
    assert push_job.main() == 75
    assert capsys.readouterr().out.count("Supabase 요금제 제한(402)") == 1


# ---- 일시 오류는 무거운 옛 조회로 바꾸지 않는다(함수가 없을 때만 되돌린다) ----

@pytest.mark.parametrize("status", [500, 503, 504])
def test_transient_errors_do_not_trigger_heavy_fallbacks(status):
    def respond(request):
        if "/rpc/" in request.url.path:
            return httpx.Response(status, json={})
        raise AssertionError("무거운 조회로 되돌아가면 안 된다: " + request.url.path)

    school = wire(job.NoticeStore(URL, KEY), respond)
    with pytest.raises(job.StoreError):
        school.subscribed_source_ids()
    school = wire(job.NoticeStore(URL, KEY), lambda r: (
        httpx.Response(200, json=[]) if "/rpc/" not in r.url.path else httpx.Response(status, json={})))
    with pytest.raises(job.StoreError):
        school.recheck_pool(["s"], NOW)
    ocr = ocr_store(respond)
    with pytest.raises(job.StoreError):
        ocr.duplicate_losers(["a/1"])
    with pytest.raises(job.StoreError):
        ocr._discover_notices(None)


def test_missing_function_is_recognised_by_404_or_postgrest_code():
    def make(status, body):
        return wire(job.NoticeStore(URL, KEY), lambda r: httpx.Response(status, json=body))

    for status, body in ((404, {}), (404, {"code": "PGRST202"}), (400, {"code": "PGRST202"})):
        with pytest.raises(job.StoreError) as info:
            make(status, body)._request("POST", "rpc/x")
        assert info.value.missing_function
    with pytest.raises(job.StoreError) as info:
        make(500, {})._request("POST", "rpc/x")
    assert not info.value.missing_function


def test_recheck_due_excludes_known_ids_in_sql_and_returns_new_rows():
    payloads = []

    def respond(request):
        path = request.url.path
        if path.endswith("rpc/recheck_important_ids"):
            return httpx.Response(200, json=[])
        if path.endswith("rpc/recheck_important_due"):
            payloads.append(json.loads(request.content))
            return httpx.Response(200, json=["s/9"])
        if request.url.params.get("id", "").startswith("in."):
            return httpx.Response(200, json=[{"id": "s/9", "source_id": "s"}])
        recent = request.url.params.get("first_seen")
        return httpx.Response(200, json=[{"id": "s/1", "source_id": "s"}] if recent else [])

    rows, _ = wire(job.NoticeStore(URL, KEY), respond).recheck_pool(["s"], NOW)
    assert payloads[0]["p_exclude"] == ["s/1"] and payloads[0]["p_limit"] == 200
    assert {r["id"] for r in rows} == {"s/1", "s/9"}


# ---- 읽는 사이 지워진 글은 본문 없이 다시 만들지 않는다 ----

def test_fill_bodies_reports_rows_deleted_meanwhile():
    store = wire(job.NoticeStore(URL, KEY), lambda r: httpx.Response(200, json=[]))
    rows = [{"id": "b/1", "body": None}]
    assert job.fill_bodies(store, rows, {"b/1": {}}) == {"b/1"}


def test_school_collection_does_not_recreate_a_notice_deleted_while_reading(monkeypatch):
    from skku_notice.model import Notice

    written = []

    def respond(request):
        if request.method == "GET" and request.url.path.endswith("platform_notices"):
            if select_of(request).startswith("id,body"):
                return httpx.Response(200, json=[])          # 그 사이 지워짐
            return httpx.Response(200, json=[{
                "id": "b/1", "source_id": "b", "article_no": "1", "title": "옛 제목", "category": "일반",
                "url": "https://www.skku.edu/1", "posted_on": "2026-12-01", "pinned": False, "deadline": None,
                "first_seen": "2026-12-01T00:00:00+09:00", "fetched_at": "2026-12-01T00:00:00+09:00",
                "changed_at": None, "change_kind": None, "previous_title": None}])
        if request.method == "GET":
            return httpx.Response(200, json=[{"id": "b", "last_success_at": None}])
        if request.url.path.endswith("platform_notices"):
            written.append(json.loads(request.content))
        return httpx.Response(201)

    store = wire(job.NoticeStore(URL, KEY), respond)
    monkeypatch.setattr(job, "fetch_list", lambda *a, **k: "")
    monkeypatch.setattr(job, "parse_list", lambda *a, **k: [Notice(
        source_id="b", article_no="1", title="새 제목", category="일반", url="https://www.skku.edu/1",
        posted_on=datetime(2026, 12, 1).date(), pinned=False)])
    monkeypatch.setattr(job, "fetch_detail", lambda *a, **k: (_ for _ in ()).throw(job.FetchError("x")))
    monkeypatch.setattr(job.time, "sleep", lambda *_: None)
    settings = {"sources": [{"id": "b", "name": "B", "url": "https://www.skku.edu/b", "kind": "skku-cms"}],
                "user_agent": "t", "timeout_seconds": 5}
    job.run_collection(settings, store, NOW)
    assert all(row["id"] != "b/1" or row.get("body") for batch in written for row in batch)


def test_ocr_does_not_enqueue_images_for_a_notice_whose_body_could_not_be_read():
    posted = []

    def respond(request):
        path = request.url.path
        if path.endswith("rpc/ocr_discover_notices"):
            return httpx.Response(200, json=[
                {"id": "ext/3", "source_id": "ext", "title": "개발 인턴", "images": ["https://www.skku.edu/c.png"],
                 "first_seen": "t", "readable": True}])
        if path.endswith("platform_sources"):
            return httpx.Response(200, json=[{"id": "ext"}])
        if path.endswith("platform_notices"):
            return httpx.Response(200, json=[])              # 읽는 사이 지워짐
        if path.endswith("rpc/dup_losers"):
            return httpx.Response(200, json=[])
        if path.endswith("platform_notice_images"):
            posted.append(json.loads(request.content))
            return httpx.Response(201)
        raise AssertionError(path)

    ocr_store(respond).discover()
    assert posted == []


# ---- 판정 워커: 조회 실패는 실행 캐시에 넣지 않는다 ----

def test_judge_store_does_not_memoize_failed_lookups():
    state = {"fail": True, "gets": 0}

    def respond(request):
        state["gets"] += 1
        if state["fail"]:
            return httpx.Response(500, json={})
        path = request.url.path
        return httpx.Response(200, json=[{"provider": "groq"}] if path.endswith("user_ai_keys")
                              else [{"ai_enabled": True}])

    store = wire(judge_job.JudgeStore(URL, KEY), respond)
    assert store.ai_keys_for("u1") == [] and store.preferences("u1") is None
    state["fail"] = False
    assert store.ai_keys_for("u1") == [{"provider": "groq"}]       # 실패가 굳지 않고 다시 읽는다
    assert store.preferences("u1") == {"ai_enabled": True}
    before = state["gets"]
    store.ai_keys_for("u1"), store.preferences("u1")
    assert state["gets"] == before                                  # 성공은 캐시한다


# ---- 외부 인턴 공고: 같은 글은 다시 쓰지 않는다 ----

EXT = {"id": "intern", "name": "인턴", "kind": "linkareer", "external": True, "url": "https://x.test"}


def _external_store(old_rows, calls):
    def respond(request):
        path = request.url.path
        if request.method == "GET" and path.endswith("platform_notices"):
            if select_of(request).startswith("id,body"):
                ids = request.url.params["id"]
                calls.append(("heavy", ids))
                return httpx.Response(200, json=[
                    {"id": r["id"], "body": "저장된 본문", "body_html": "<p>x</p>",
                     "attachments": [], "images": []}
                    for r in old_rows if f'"{r["id"]}"' in ids])
            if request.url.params.get("fetched_at") == "is.null":
                return httpx.Response(200, json=[])
            return httpx.Response(200, json=old_rows)
        if request.method == "GET":
            return httpx.Response(200, json=[{"id": "intern", "last_success_at": None}])
        if path.endswith("platform_notices"):
            calls.append(("write", [r["id"] for r in json.loads(request.content)]))
        return httpx.Response(201)

    return wire(job.NoticeStore(URL, KEY), respond)


def _old(no, **extra):
    return {"id": f"intern/{no}", "source_id": "intern", "article_no": str(no), "title": "인턴",
            "category": "인턴", "url": f"https://x.test/{no}", "posted_on": "2026-12-10",
            "pinned": False, "deadline": None,
            "first_seen": "2026-12-10T00:00:00+09:00", "fetched_at": "2026-12-10T01:00:00+09:00",
            "changed_at": None, "change_kind": None, "previous_title": None, **extra}


def _run_external(monkeypatch, store, postings):
    from skku_notice.model import Notice

    posted = datetime(2026, 12, 10).date()
    notices = [(Notice("intern", str(no), "인턴", "인턴", f"https://x.test/{no}", posted, False), deadline)
               for no, deadline in postings]
    monkeypatch.setitem(job.COLLECTORS, "linkareer", lambda post, now, source_id: notices)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    settings = {"sources": [EXT], "user_agent": "t", "timeout_seconds": 2}
    return job.run_external_collection(settings, store, NOW, post=lambda *a: None)


def test_external_unchanged_posting_is_not_rewritten_even_with_different_timestamp_notation(monkeypatch):
    calls = []
    store = _external_store([_old(1, deadline="2026-12-31T14:59:00+00:00")], calls)
    # KST 표기의 같은 순간: 같은 글로 보고 쓰지 않는다.
    _run_external(monkeypatch, store, [(1, "2026-12-31T23:59:00+09:00")])
    assert not [c for c in calls if c[0] in ("write", "heavy")]


def test_external_deadline_change_between_none_and_value_forces_rewrite(monkeypatch):
    changes = ((None, "2026-12-31T23:59:00+09:00"), ("2026-12-31T14:59:00+00:00", None))
    for old_deadline, new_deadline in changes:
        calls = []
        store = _external_store([_old(1, deadline=old_deadline)], calls)
        _run_external(monkeypatch, store, [(1, new_deadline)])
        assert ("write", ["intern/1"]) in calls
        assert ("heavy", 'in.("intern/1")') in calls          # 다시 쓰는 글만 본문류를 채운다


def test_external_waiting_and_stale_rows_are_written_and_bodies_filled_only_for_rewritten(monkeypatch):
    calls = []
    waiting = _old(2, fetched_at=None)                     # 본문을 아직 못 받은 글: 다시 읽어 써야 한다
    unchanged = _old(1)
    store = _external_store([unchanged, waiting], calls)
    monkeypatch.setattr(job, "source_detail", lambda *a, **k: "<html></html>", raising=False)
    monkeypatch.setattr(job, "parse_job_detail", lambda *a, **k: (_ for _ in ()).throw(job.ParseError("x")))
    _run_external(monkeypatch, store, [(1, None), (2, None)])
    writes = [c[1] for c in calls if c[0] == "write"]
    assert writes and "intern/2" in writes[0] and "intern/1" not in writes[0]
    heavy = [c[1] for c in calls if c[0] == "heavy"]
    assert heavy == ['in.("intern/2")']                    # 바뀌지 않은 글(1)의 본문은 읽지 않는다
