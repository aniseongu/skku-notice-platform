import json
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest

from skku_notice import scheduled_collection as collection
from skku_notice.fetch import FetchError
from skku_notice.scheduled_collection import StoreError

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch):
    monkeypatch.setattr(collection.time, "sleep", lambda _seconds: None)
    # 학생인재개발팀은 공개 목록 HTML을 그대로 읽는다(원본과 같다). 네트워크 없이 보관한 화면으로 대신한다.
    list_page = (FIXTURES / "skku_career_intern_list_2026-11-06.html").read_text()
    view_page = (FIXTURES / "skku_career_intern_view_165070_2026-11-06.html").read_text()
    monkeypatch.setattr(collection, "fetch_list", lambda url, agent, timeout: list_page)
    monkeypatch.setattr(collection, "fetch_detail", lambda url, agent, timeout: view_page)


NOW = datetime(2026, 11, 7, 3, 0, tzinfo=UTC)
SETTINGS = {
    "user_agent": "test",
    "timeout_seconds": 5,
    "request_gap_seconds": 0,
    "sources": [
        {"id": "cse-notice", "kind": "skku-cms", "name": "학교", "url": "https://cse.skku.edu/n"},
        {"id": "linkareer-intern", "kind": "linkareer", "name": "링커리어", "url": "https://linkareer.com/list/intern",
         "external": True},
    ],
}
CAREER = {"id": "skku-career-intern", "kind": "skku-career-intern", "name": "학생인재개발팀",
          "url": "https://job.skku.edu/Recruit/RecruitInternList.aspx?rp=1", "external": True}


def _columns(table: str) -> set[str]:
    """migration에 실제로 있는 열. 가짜 저장소가 없는 열을 받아 주지 않게 한다."""
    columns: set[str] = set()
    for path in sorted((Path(__file__).parents[1] / "supabase" / "migrations").glob("*.sql")):
        sql = re.sub(r"--.*", "", path.read_text())
        create = rf"create table (?:if not exists )?public\.{table} \((.*?)\n\);"
        for body in re.findall(create, sql, re.S):
            names = re.findall(r"^\s+([a-z_]+) ", body, re.M)
            columns |= {name for name in names if name not in ("primary", "constraint")}
        for body in re.findall(rf"alter table (?:only )?public\.{table}\b(.*?);", sql, re.S):
            columns |= set(re.findall(r"add column (?:if not exists )?([a-z_]+)", body))
    return columns


class MemoryStore:
    def __init__(self, sources=None, notices=None):
        self.rest = {}
        self.sources = sources or {}
        self.rows = notices or {}
        self.upserts = []

    def source(self, source_id):
        return self.sources.get(source_id)

    def notices(self, source_id, numbers):
        keys = [f"{source_id}/{n}" for n in numbers]
        return {key: self.rows[key] for key in keys if key in self.rows}

    def deleted_numbers(self, source_id, numbers):
        return set()

    def fetched_external_numbers(self, source_id, limit=300):
        return [r["article_no"] for r in self.rows.values()
                if r["source_id"] == source_id and r.get("fetched_at")]

    def unfetched_external(self, source_id, limit=50):
        return [r for r in self.rows.values() if r["source_id"] == source_id and not r.get("fetched_at")]

    def rest_until(self, source_id):
        assert {"source_id", "blocked_until"} <= _columns("platform_source_rest")
        return self.rest.get(source_id)

    def set_rest(self, source_id, until):
        self.rest[source_id] = until

    def upsert(self, table, rows):
        if table == "platform_sources":
            unknown = {key for row in rows for key in row} - _columns(table)
            assert not unknown, f"없는 열: {unknown}"
        self.upserts.append((table, rows))
        for row in rows:
            (self.sources if table == "platform_sources" else self.rows)[row["id"]] = row


def fake_post(count=7, detail_ok=True):
    calls = []

    def post(url, body, headers):
        calls.append(body)
        if "activities" in body["query"]:
            start = int((NOW - timedelta(days=1)).timestamp() * 1000)
            close = int((NOW + timedelta(days=5)).timestamp() * 1000)
            return {"data": {"activities": {"nodes": [
                {"id": str(1000 + i), "title": f"백엔드 인턴 {i}", "organizationName": "회사",
                 "recruitStartAt": start, "recruitCloseAt": close, "categories": [],
                 "distinctInternTypes": [{"name": "개발"}]} for i in range(count)]}}}
        number = body["variables"]["id"]
        if not detail_ok:
            return {"data": {"activity": None}, "errors": [{"message": "x"}]}
        return {"data": {"activity": {"id": number, "detailText": {"text": "<p>주요 업무: 서버 개발</p>"}}}}

    post.calls = calls
    return post


def test_collects_list_then_at_most_five_bodies_and_skips_non_external_boards():
    store, post = MemoryStore(), fake_post(count=7)
    total, failed = collection.run_external_collection(SETTINGS, store, NOW, post)
    assert (total, failed) == (7, 0)
    assert store.sources["linkareer-intern"]["external"] is True
    assert "cse-notice" not in store.sources
    rows = [r for r in store.rows.values()]
    assert len(rows) == 7 and all(r["source_id"] == "linkareer-intern" and r["pinned"] is False for r in rows)
    assert sum(1 for r in rows if r["fetched_at"]) == 5
    assert all("서버 개발" in r["body"] for r in rows if r["fetched_at"])
    assert sum(1 for c in post.calls if "activities" in c["query"]) == 1  # one list request per site
    assert rows[0]["deadline"]


def test_does_not_hit_the_site_again_within_an_hour_and_continues_bodies_after():
    store = MemoryStore()
    collection.run_external_collection(SETTINGS, store, NOW, fake_post(count=7))
    again = fake_post(count=7)
    assert collection.run_external_collection(SETTINGS, store, NOW + timedelta(minutes=30), again) == (0, 0)
    assert again.calls == []
    later = fake_post(count=7)
    collection.run_external_collection(SETTINGS, store, NOW + timedelta(minutes=60), later)
    assert all(r["fetched_at"] for r in store.rows.values())
    assert sum(1 for c in later.calls if "activities" not in c["query"]) == 2  # only the two still missing


def test_failed_body_stays_empty_for_a_retry_and_title_change_is_recorded():
    store = MemoryStore()
    collection.run_external_collection(SETTINGS, store, NOW, fake_post(count=2, detail_ok=False))
    assert all(r["fetched_at"] is None and r["body"] is None for r in store.rows.values())
    store.rows["linkareer-intern/1000"]["title"] = "[회사] 예전 제목"
    later = NOW + timedelta(hours=2)
    collection.run_external_collection(SETTINGS, store, later, fake_post(count=2))
    row = store.rows["linkareer-intern/1000"]
    assert row["change_kind"] == "제목" and row["previous_title"] == "[회사] 예전 제목" and row["changed_at"]
    assert row["fetched_at"]


def test_list_failure_is_counted_and_does_not_raise():
    def broken(url, body, headers):
        return {"errors": [{"message": "x"}]}

    assert collection.run_external_collection(SETTINGS, MemoryStore(), NOW, broken) == (0, 1)


def test_school_career_center_is_read_from_its_public_list_with_the_same_limits():
    settings = {**SETTINGS, "sources": [CAREER]}
    store = MemoryStore()
    now = datetime(2026, 11, 3, 3, 0, tzinfo=UTC)
    total, failed = collection.run_external_collection(settings, store, now)
    assert (total, failed) == (20, 0)
    assert store.sources["skku-career-intern"]["external"] is True
    rows = list(store.rows.values())
    assert len(rows) == 20 and all(r["source_id"] == "skku-career-intern" for r in rows)
    assert sum(1 for r in rows if r["fetched_at"]) <= collection.EXTERNAL_DETAILS_PER_RUN
    # 한 시간 안에는 다시 읽지 않는다.
    assert collection.run_external_collection(settings, store, now + timedelta(minutes=30)) == (0, 0)


def test_career_center_parse_failure_is_counted_and_does_not_raise(monkeypatch):
    monkeypatch.setattr(collection, "fetch_list", lambda url, agent, timeout: "<html></html>")
    assert collection.run_external_collection({**SETTINGS, "sources": [CAREER]}, MemoryStore(), NOW) == (0, 1)


def test_paused_external_board_is_not_requested_and_is_listed_for_clearing():
    paused = {"id": "x-intern", "kind": "linkareer", "name": "멈춤", "url": "https://linkareer.com/x",
              "external": True, "paused": True}
    settings = {**SETTINGS, "sources": [*SETTINGS["sources"], paused]}
    store = MemoryStore()
    assert collection.run_external_collection(settings, store, NOW, fake_post(count=1)) == (1, 0)
    assert "x-intern" not in store.sources
    assert collection.paused_sources(settings) == ["x-intern"]


def test_jasoseol_is_paused_in_the_real_config_and_never_requested():
    import yaml
    config = yaml.safe_load((Path(__file__).parents[1] / "config" / "sources.yaml").read_text())
    assert collection.paused_sources(config) == ["jasoseol-intern"]
    source = next(s for s in config["sources"] if s["id"] == "jasoseol-intern")
    settings = {**SETTINGS, "sources": [source]}
    store = MemoryStore()

    def no_request(*_args, **_kwargs):
        raise AssertionError("멈춘 출처에 요청을 보냈다")

    assert collection.run_external_collection(settings, store, NOW, no_request) == (0, 0)
    assert "jasoseol-intern" not in store.sources


def _linkareer_only():
    return {**SETTINGS, "sources": [SETTINGS["sources"][1]]}


def _real_fetch(monkeypatch, status, *, at: str):
    """실제 fetch 코드에 상태 코드를 돌려준다. at="list"는 목록부터, "detail"은 본문에서 거절한다."""
    from skku_notice import fetch

    sent = []
    real_client = httpx.Client
    listing = fake_post(count=3)

    def respond(request):
        sent.append(request)
        body = json.loads(request.content)
        if at == "detail" and "activities" in body["query"]:
            return httpx.Response(200, json=listing(None, body, None))
        return httpx.Response(status)

    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: {"8.8.8.8"})
    monkeypatch.setattr(fetch.httpx, "Client",
                        lambda **kwargs: real_client(transport=httpx.MockTransport(respond)))
    monkeypatch.setattr(collection.time, "sleep", lambda _: None)
    return sent


MIDNIGHT = datetime(2026, 11, 7, 15, 0, tzinfo=UTC)   # NOW의 한국 시각 다음 날 0시


@pytest.mark.parametrize("status", [403, 429])
@pytest.mark.parametrize("at,first_requests", [("list", 1), ("detail", 2)])
def test_refused_source_sends_nothing_more_until_tomorrow(monkeypatch, status, at, first_requests):
    sent = _real_fetch(monkeypatch, status, at=at)
    store = MemoryStore()
    failures = {}
    _, failed = collection.run_external_collection(_linkareer_only(), store, NOW, failures=failures)
    assert (failed, len(sent)) == (1, first_requests) and "linkareer-intern" in failures
    assert store.rest["linkareer-intern"] == MIDNIGHT
    if at == "detail":
        assert len(store.rows) == 3   # 받은 목록은 남긴다
    for later in (NOW + timedelta(minutes=30), MIDNIGHT - timedelta(seconds=1)):
        assert collection.run_external_collection(_linkareer_only(), store, later) == (0, 1)
    assert len(sent) == first_requests
    collection.run_external_collection(_linkareer_only(), store, MIDNIGHT)
    assert len(sent) > first_requests


LEASE = timedelta(hours=2)


def test_admin_can_tell_refused_from_resting(monkeypatch):
    _real_fetch(monkeypatch, 403, at="list")
    store = MemoryStore()
    for now, kind in ((NOW, "BlockedError"), (NOW + timedelta(minutes=30), "RestingError")):
        failures = {}
        collection.run_external_collection(_linkareer_only(), store, now, failures=failures)
        assert failures == {"linkareer-intern": kind}


class FlakyRest(MemoryStore):
    """쉼 저장 중 fail(until)이 참인 것만 실패한다."""

    def __init__(self, fail):
        super().__init__()
        self.fail, self.writes = fail, []

    def set_rest(self, source_id, until):
        self.writes.append(until)
        if self.fail(until, self.writes):
            raise StoreError("rest")
        super().set_rest(source_id, until)


def test_request_is_guarded_by_a_short_lease_and_release_is_retried_once(monkeypatch):
    monkeypatch.setattr(collection.time, "sleep", lambda _: None)
    store = FlakyRest(lambda until, writes: until is None and writes.count(None) == 1)
    collection.run_external_collection(_linkareer_only(), store, NOW, fake_post(count=1))
    assert store.writes == [NOW + LEASE, None, None]
    assert store.rest == {"linkareer-intern": None}

    # 두 번 다 실패하면 2시간 쉼만 남는다(다음 날까지 막히지 않는다).
    store = FlakyRest(lambda until, writes: until is None)
    collection.run_external_collection(_linkareer_only(), store, NOW, fake_post(count=1))
    assert store.writes == [NOW + LEASE, None, None]
    assert store.rest == {"linkareer-intern": NOW + LEASE}


def test_failed_extension_keeps_the_lease_and_the_next_refusal_extends_again(monkeypatch):
    monkeypatch.setattr(collection.time, "sleep", lambda _: None)
    sent = _real_fetch(monkeypatch, 429, at="list")
    broken = [True]
    store = FlakyRest(lambda until, writes: broken[0] and until == MIDNIGHT)
    collection.run_external_collection(_linkareer_only(), store, NOW)
    assert store.rest == {"linkareer-intern": NOW + LEASE}
    assert collection.run_external_collection(_linkareer_only(), store, NOW + LEASE / 2) == (0, 1)
    assert len(sent) == 1
    broken[0] = False
    collection.run_external_collection(_linkareer_only(), store, NOW + LEASE)
    assert len(sent) == 2 and store.rest == {"linkareer-intern": MIDNIGHT}


def test_success_and_ordinary_failure_leave_no_rest_behind():
    store = MemoryStore()
    collection.run_external_collection(_linkareer_only(), store, NOW, fake_post(count=1))
    assert store.rest == {"linkareer-intern": None}

    def broken(url, body, headers):
        raise FetchError("boom")

    store = MemoryStore()
    assert collection.run_external_collection(_linkareer_only(), store, NOW, broken) == (0, 1)
    assert store.rest == {"linkareer-intern": None}


@pytest.mark.parametrize("broken", ["read_missing_table", "read_error", "save"])
def test_rest_state_that_cannot_be_read_or_saved_means_no_request(broken):
    """표가 없는 migration 전 상태(PostgREST 404)를 포함해, 실제 NoticeStore로 확인한다."""
    seen = []

    def respond(request):
        seen.append((request.method, request.url.path))
        if request.url.path.endswith("platform_source_rest"):
            if broken == "read_missing_table":
                return httpx.Response(404, json={"code": "PGRST205"})
            if broken == "read_error" or (broken == "save" and request.method == "POST"):
                return httpx.Response(500)
        return httpx.Response(200, json=[])

    store = collection.NoticeStore("https://db.supabase.co", "sb_secret_test")
    store.client = httpx.Client(transport=httpx.MockTransport(respond), base_url="https://db.supabase.co/rest/v1/")

    def no_request(*_args):
        raise AssertionError("쉼 상태를 모르면 요청하지 않는다")

    assert collection.run_external_collection(_linkareer_only(), store, NOW, no_request) == (0, 1)
    assert any(path.endswith("platform_source_rest") for _, path in seen)


def _stored(number, **over):
    row = {"id": f"linkareer-intern/{number}", "source_id": "linkareer-intern", "article_no": str(number),
           "title": "옛 목록 글", "category": None, "url": f"https://linkareer.com/activity/{number}",
           "posted_on": (NOW - timedelta(days=3)).date().isoformat(), "pinned": False,
           "deadline": (NOW + timedelta(days=30)).date().isoformat(),
           "first_seen": (NOW - timedelta(days=3)).isoformat(), "fetched_at": None, "body": None}
    return {**row, **over}


def test_unfetched_notice_missing_from_the_listing_is_fetched_with_leftover_quota():
    store = MemoryStore(notices={"linkareer-intern/9": _stored(9)})
    post = fake_post(count=2)
    collection.run_external_collection(SETTINGS, store, NOW, post)
    row = store.rows["linkareer-intern/9"]
    assert row["fetched_at"] and "서버 개발" in row["body"]
    assert row["first_seen"] == (NOW - timedelta(days=3)).isoformat() and row["title"] == "옛 목록 글"


def test_stale_retry_respects_cap_and_skips_expired_or_old():
    stored = {f"linkareer-intern/{n}": _stored(n) for n in (11, 12, 13)}
    stored["linkareer-intern/20"] = _stored(20, deadline=(NOW - timedelta(days=1)).date().isoformat())
    old = (NOW - timedelta(days=90)).isoformat()
    stored["linkareer-intern/21"] = _stored(21, posted_on=old[:10], first_seen=old)
    store = MemoryStore(notices=stored)
    post = fake_post(count=3)  # 3 listed bodies use 3 of 5, leaving 2 for stale ones
    collection.run_external_collection(SETTINGS, store, NOW, post)
    assert sum(1 for c in post.calls if "activities" not in c["query"]) == 5
    assert sum(1 for n in (11, 12, 13) if store.rows[f"linkareer-intern/{n}"]["fetched_at"]) == 2
    assert not store.rows["linkareer-intern/20"]["fetched_at"]
    assert not store.rows["linkareer-intern/21"]["fetched_at"]


def test_stale_fetch_failure_keeps_it_unfetched_and_logs(capsys):
    store = MemoryStore(notices={"linkareer-intern/9": _stored(9)})
    collection.run_external_collection(SETTINGS, store, NOW, fake_post(count=0, detail_ok=False))
    assert store.rows["linkareer-intern/9"]["fetched_at"] is None
    assert "linkareer-intern/9: 본문 실패" in capsys.readouterr().out
