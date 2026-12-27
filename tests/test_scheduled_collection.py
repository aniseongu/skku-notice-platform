from dataclasses import replace
from datetime import date, datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import httpx
import pytest

from skku_notice import scheduled_collection as job
from skku_notice.fetch import FetchError
from skku_notice.model import Notice

NOW = datetime(2026, 11, 7, 3, tzinfo=ZoneInfo("Asia/Seoul"))
SOURCES = [
    {"id": "school", "name": "학교", "kind": "skku-cms", "url": "https://www.skku.edu/notice"},
    {"id": "intern", "name": "인턴", "kind": "linkareer", "external": True, "url": "https://x.test"},
]
SETTINGS = {"sources": SOURCES, "user_agent": "test", "timeout_seconds": 2}
NOTICE = Notice(
    "school",
    "123",
    "학교 공지",
    "학사",
    "https://www.skku.edu/notice?articleNo=123",
    date(2026, 11, 6),
    False,
)


class MemoryStore:
    def __init__(self):
        self.sources = {}
        self.rows = {}
        self.writes = []
        self.important = set()
        self.rest = {}

    def rest_until(self, source_id):
        return self.rest.get(source_id)

    def set_rest(self, source_id, until):
        self.rest[source_id] = until

    def recheck_pool(self, source_ids, now):
        rows = [r.copy() for r in self.rows.values() if r["source_id"] in source_ids and r.get("fetched_at")]
        return rows, set(self.important)

    def update_recheck(self, row, values):
        saved = self.rows[row["id"]]
        if (values.get("fetched_at") and values["fetched_at"] != saved.get("fetched_at")
                and (saved.get("recheck_failed_at") or saved.get("source_gone_at"))):
            saved.update(recheck_failed_at=None, recheck_404_since=None, recheck_5xx_since=None,
                         recheck_5xx_count=0, source_gone_at=None)
        saved.update(values)
        return True

    def unfetched_external(self, source_id, limit=50):
        return [r.copy() for r in self.rows.values()
                if r["source_id"] == source_id and not r.get("fetched_at")]

    def mark_body_failed(self, notice_id, stamp):
        self.rows[notice_id]["recheck_failed_at"] = stamp

    def source(self, source_id):
        return self.sources.get(source_id)

    def deleted_numbers(self, source_id, article_numbers):
        return {n for n in article_numbers if f"{source_id}/{n}" in getattr(self, "tombstones", set())}

    def notices(self, source_id, article_numbers):
        return {
            key: row.copy()
            for key, row in self.rows.items()
            if key == f"{source_id}/{row['article_no']}" and row["article_no"] in article_numbers
        }

    def upsert(self, table, rows):
        self.writes.append((table, rows))
        for row in rows:
            target = self.sources if table == "platform_sources" else self.rows
            target[row["id"]] = {**target.get(row["id"], {}), **row}   # merge-duplicates는 보낸 열만 바꾼다


def test_collect_once_per_board_and_skip_unchanged_details(monkeypatch):
    store = MemoryStore()
    calls = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda url, *_: calls.append(("list", url)) or "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: [NOTICE, NOTICE])
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: calls.append(("detail", url)) or "detail")
    monkeypatch.setattr(
        job,
        "parse_detail",
        lambda *_: SimpleNamespace(body_text="본문", body_html="<p>본문</p>", attachments=(), images=()),
    )
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    assert len(store.rows) == 1
    assert store.rows["school/123"]["body"] == "본문"
    assert [x[0] for x in calls] == ["list", "detail"]
    calls.clear()
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    assert [x[0] for x in calls] == ["list"]
    assert store.sources["school"]["last_success_at"] == NOW.isoformat()


def test_shared_board_uses_checked_fetch_and_preserves_images_for_ocr(monkeypatch):
    store = MemoryStore()
    shared = {**SOURCES[0], "shared": True, "on_demand": True}
    settings = {**SETTINGS, "sources": [shared]}
    calls = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: pytest.fail("unchecked list fetch"))
    monkeypatch.setattr(job, "fetch_detail", lambda *_: pytest.fail("unchecked detail fetch"))
    monkeypatch.setattr(job, "fetch_shared_page", lambda board, url: calls.append((board, url)) or "html")
    monkeypatch.setattr(job, "parse_list", lambda *_: [NOTICE])
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(),
        images=("https://www.skku.edu/image.png",)))
    assert job.run_collection(settings, store, NOW, set()) == (0, 0)
    assert job.run_collection(settings, store, NOW, {"school"}) == (1, 0)
    assert len(calls) == 2
    assert store.sources["school"]["shared_board"] is True
    assert store.rows["school/123"]["images"] == ["https://www.skku.edu/image.png"]


def test_failed_board_does_not_replace_last_success(monkeypatch):
    store = MemoryStore()
    store.sources["school"] = {**SOURCES[0], "last_success_at": "2026-11-01T00:00:00+09:00"}
    monkeypatch.setattr(job, "fetch_list", lambda *_: (_ for _ in ()).throw(FetchError("failed")))
    assert job.run_collection(SETTINGS, store, NOW) == (0, 1)
    assert store.sources["school"]["last_success_at"] == "2026-11-01T00:00:00+09:00"
    assert not store.writes


def test_secret_key_is_sent_only_as_apikey_and_invalid_host_is_rejected():
    with pytest.raises(ValueError):
        job.NoticeStore("https://example.com", "sb_secret_test")
    store = job.NoticeStore("https://example.supabase.co", "sb_secret_test")
    calls = []
    store.client._transport = httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(200, json=[])
    )
    try:
        assert store.source("school") is None
        assert calls[0].headers["apikey"] == "sb_secret_test"
        assert "authorization" not in calls[0].headers
    finally:
        store.close()


def test_detail_failure_keeps_old_text_and_retries_next_run(monkeypatch):
    store = MemoryStore()
    store.rows["school/123"] = {
        "id": "school/123",
        "source_id": "school",
        "article_no": "123",
        "title": "이전 제목",
        "category": "학사",
        "url": NOTICE.url,
        "posted_on": "2026-11-06",
        "pinned": False,
        "deadline": None,
        "first_seen": "2026-11-01T00:00:00+09:00",
        "fetched_at": "2026-11-01T00:00:00+09:00",
        "body": "이전 본문",
        "body_html": None,
        "attachments": [],
        "images": [],
    }
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: [NOTICE])
    monkeypatch.setattr(job, "fetch_detail", lambda *_: (_ for _ in ()).throw(FetchError("failed")))
    board_failures, detail_failures = {}, {}
    assert job.run_collection(
        SETTINGS, store, NOW, failures=board_failures, detail_failures=detail_failures,
    ) == (1, 0)
    assert board_failures == {}
    assert detail_failures == {"school": 1}
    assert store.rows["school/123"]["body"] == "이전 본문"
    assert store.rows["school/123"]["fetched_at"] is None
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(
        job,
        "parse_detail",
        lambda *_: SimpleNamespace(
            body_text="새 본문", body_html="<p>새 본문</p>", attachments=(), images=()
        ),
    )
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    assert store.rows["school/123"]["body"] == "새 본문"
    assert store.rows["school/123"]["first_seen"] == "2026-11-01T00:00:00+09:00"


def test_title_change_delayed_by_detail_budget_is_retried(monkeypatch):
    store = MemoryStore()
    store.rows["school/123"] = {
        "id": "school/123", "source_id": "school", "article_no": "123", "title": "이전 제목",
        "category": NOTICE.category, "url": NOTICE.url, "posted_on": NOTICE.posted_on.isoformat(),
        "pinned": False, "first_seen": NOW.isoformat(), "fetched_at": NOW.isoformat(),
        "body": "이전 본문", "body_html": None, "attachments": [], "images": [],
    }
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: [NOTICE])
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="수정된 본문", body_html=None, attachments=(), images=()))
    monkeypatch.setattr(job, "DETAIL_BUDGET", 0)
    job.run_collection(SETTINGS, store, NOW)
    assert store.rows["school/123"]["fetched_at"] is None
    assert store.rows["school/123"]["body"] == "이전 본문"
    monkeypatch.setattr(job, "DETAIL_BUDGET", 1)
    job.run_collection(SETTINGS, store, NOW)
    assert store.rows["school/123"]["body"] == "수정된 본문"


def test_one_failed_board_does_not_stop_other_boards(monkeypatch):
    from dataclasses import replace

    store = MemoryStore()
    second = {**SOURCES[0], "id": "school2", "url": "https://www.skku.edu/other"}
    settings = {**SETTINGS, "sources": [SOURCES[0], second]}
    monkeypatch.setattr(job.time, "sleep", lambda _: None)

    def fetch(url, *_):
        if url == SOURCES[0]["url"]:
            raise FetchError("first board unavailable")
        return "list"

    monkeypatch.setattr(job, "fetch_list", fetch)
    monkeypatch.setattr(
        job, "parse_list", lambda _html, source_id, _url: [replace(NOTICE, source_id=source_id)]
    )
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(
        job,
        "parse_detail",
        lambda *_: SimpleNamespace(body_text="본문", body_html="<p>본문</p>", attachments=(), images=()),
    )
    assert job.run_collection(settings, store, NOW) == (1, 1)
    assert "school/123" not in store.rows
    assert store.rows["school2/123"]["body"] == "본문"


def test_old_body_is_rechecked_and_changes_are_recorded(monkeypatch):
    store = MemoryStore()
    store.important = {"school/123"}
    store.rows["school/123"] = {
        "id": "school/123",
        "source_id": "school",
        "article_no": "123",
        "title": NOTICE.title,
        "category": NOTICE.category,
        "url": NOTICE.url,
        "posted_on": NOTICE.posted_on.isoformat(),
        "pinned": False,
        "deadline": None,
        "first_seen": "2026-11-01T00:00:00+09:00",
        "fetched_at": "2026-11-01T00:00:00+09:00",
        "body": "이전 본문",
        "body_html": "<p>이전 본문</p>",
        "attachments": [],
        "images": [],
    }
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: [NOTICE])
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(
        job,
        "parse_detail",
        lambda *_: SimpleNamespace(
            body_text="새 본문", body_html="<p>새 본문</p>", attachments=(), images=()
        ),
    )
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    assert store.rows["school/123"]["body"] == "새 본문"
    assert store.rows["school/123"]["change_kind"] == "본문"
    assert store.rows["school/123"]["changed_at"] == NOW.isoformat()
    assert store.rows["school/123"]["first_seen"] == "2026-11-01T00:00:00+09:00"


def test_one_transient_failure_does_not_hide_a_real_edit(monkeypatch):
    """일시 실패 한 번(recheck_failed_at만 있음) 뒤 성공에서 바뀐 본문은 '수정됨'으로 기록한다."""
    store = MemoryStore()
    store.important = {"school/123"}
    store.rows["school/123"] = {
        "id": "school/123",
        "source_id": "school",
        "article_no": "123",
        "title": NOTICE.title,
        "category": NOTICE.category,
        "url": NOTICE.url,
        "posted_on": NOTICE.posted_on.isoformat(),
        "pinned": False,
        "deadline": None,
        "first_seen": "2026-11-01T00:00:00+09:00",
        "fetched_at": "2026-11-01T00:00:00+09:00",
        "body": "이전 본문",
        "body_html": "<p>이전 본문</p>",
        "attachments": [],
        "images": [],
        "recheck_failed_at": "2026-11-01T06:00:00+09:00",
    }
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: [NOTICE])
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(
        job,
        "parse_detail",
        lambda *_: SimpleNamespace(
            body_text="새 본문", body_html="<p>새 본문</p>", attachments=(), images=()
        ),
    )
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    assert store.rows["school/123"]["body"] == "새 본문"
    assert store.rows["school/123"]["change_kind"] == "본문"
    assert store.rows["school/123"]["changed_at"] == NOW.isoformat()
    assert store.rows["school/123"]["first_seen"] == "2026-11-01T00:00:00+09:00"


def test_old_notice_is_not_rechecked_unless_it_is_important_or_recent(monkeypatch):
    # 원본(alert)처럼 중요하지도 새 글도 아닌 글은 다시 읽지 않는다.
    assert _recheck_requests(monkeypatch, [("1", 200, 100), ("2", 300, 50)]) == []


def test_important_notices_are_rechecked_first_and_at_most_three_per_run(monkeypatch):
    requested = _recheck_requests(
        monkeypatch,
        [("1", 10, 4), ("2", 12, 5), ("3", 9, 4), ("4", 8, 4), ("5", 300, 20), ("6", 400, 30)],
        important={"school/5", "school/6"},
    )
    # 중요한 글(오래 전에 읽은 것부터) 먼저, 남은 자리는 새 글(최신 first_seen 먼저).
    assert requested == [
        "https://www.skku.edu/notice?articleNo=6",
        "https://www.skku.edu/notice?articleNo=5",
        "https://www.skku.edu/notice?articleNo=4",
    ]


def test_important_notice_waits_twelve_hours_and_passed_deadlines_are_skipped(monkeypatch):
    assert _recheck_requests(monkeypatch, [("1", 300, 11)], important={"school/1"}) == []
    assert len(_recheck_requests(monkeypatch, [("1", 300, 13)], important={"school/1"})) == 1
    assert _recheck_requests(monkeypatch, [("1", 10, 4)], deadline=(NOW.replace(day=1)).isoformat()) == []


def recheck_row(number, *, source_id="school", fetched_at=NOW - timedelta(days=4)):
    return {
        "id": f"{source_id}/{number}", "source_id": source_id, "article_no": str(number),
        "url": f"https://www.skku.edu/{source_id}/notice.do?mode=view&articleNo={number}",
        "first_seen": (NOW - timedelta(days=5)).isoformat(), "fetched_at": fetched_at.isoformat(),
        "body": "보관된 본문", "body_html": "<p>보관된 본문</p>",
    }


def raise_detail_http(status, url):
    request = httpx.Request("GET", url)
    try:
        httpx.Response(status, request=request).raise_for_status()
    except httpx.HTTPStatusError as exc:
        raise FetchError("detail fetch failed") from exc


def setup_recheck_board(monkeypatch, rows, *, shared=False):
    store = MemoryStore()
    store.rows = {row["id"]: row.copy() for row in rows}
    source = {**SOURCES[0], "shared": shared}
    settings = {**SETTINGS, "sources": [source]}
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: [])
    monkeypatch.setattr(job, "parse_detail", lambda body, *_: SimpleNamespace(
        body_text=body, body_html=f"<p>{body}</p>", attachments=(), images=()))
    return store, settings


@pytest.mark.parametrize("shared", [False, True])
def test_recheck_404_needs_two_observations_six_hours_apart_and_retries_weekly(monkeypatch, shared):
    bad = {**recheck_row(123), "first_seen": NOW.isoformat()}
    peer = {**recheck_row(124), "first_seen": NOW.isoformat()}
    store, settings = setup_recheck_board(monkeypatch, [bad, peer], shared=shared)
    recovered = False
    hits = []

    def fetch(url, *_):
        if url == settings["sources"][0]["url"]:
            return "list"
        hits.append(url)
        if url == bad["url"] and not recovered:
            if shared:
                raise job.BoardProbeError("page unavailable", http_status=404)
            raise_detail_http(404, url)
        return "복구된 본문"

    monkeypatch.setattr(job, "fetch_detail", fetch)
    monkeypatch.setattr(job, "fetch_shared_page", lambda _, url: fetch(url))
    for hours in (0, 3):
        job.run_collection(settings, store, NOW + timedelta(hours=hours))
        assert not store.rows[bad["id"]].get("source_gone_at")
    excluded_at = NOW + timedelta(hours=6)
    job.run_collection(settings, store, excluded_at)
    saved = store.rows[bad["id"]]
    assert hits.count(bad["url"]) == 3
    assert saved["source_gone_at"] == excluded_at.isoformat()
    assert saved["body"] == bad["body"] and saved["fetched_at"] == bad["fetched_at"]

    job.run_collection(settings, store, excluded_at + timedelta(days=6))
    assert hits.count(bad["url"]) == 3
    job.run_collection(settings, store, excluded_at + timedelta(days=7))
    assert hits.count(bad["url"]) == 4
    assert saved["source_gone_at"] == excluded_at.isoformat()
    recovered = True
    job.run_collection(settings, store, excluded_at + timedelta(days=8))
    assert hits.count(bad["url"]) == 4

    retry_at = excluded_at + timedelta(days=14)
    job.run_collection(settings, store, retry_at)
    assert hits.count(bad["url"]) == 5
    assert saved["body"] == "복구된 본문"
    # 복구 성공은 본문만 갱신하고 "수정됨"으로 기록하지 않는다.
    assert not saved.get("changed_at") and not saved.get("change_kind")
    assert saved["source_gone_at"] is None
    assert saved["recheck_failed_at"] is None and saved["recheck_404_since"] is None
    assert saved["recheck_5xx_since"] is None and saved["recheck_5xx_count"] == 0


def test_recovery_check_only_takes_slots_left_by_regular_candidates():
    old = NOW - timedelta(days=8)
    gone = {**recheck_row(900, fetched_at=NOW - timedelta(days=20)),
            "source_gone_at": old.isoformat(), "recheck_failed_at": old.isoformat()}
    urgent = [{**recheck_row(n), "first_seen": (NOW - timedelta(days=9)).isoformat()} for n in (1, 2, 3)]
    important = {r["id"] for r in urgent}
    picked = job.recheck_candidates(urgent + [gone], important, NOW)
    assert [r["id"] for r in picked] == [r["id"] for r in urgent]
    picked = job.recheck_candidates(urgent[:2] + [gone, {**gone, "id": "school/901"}], important, NOW)
    assert [r["id"] for r in picked].count("school/900") + [r["id"] for r in picked].count("school/901") == 1
    assert len(picked) == 3


def test_overdue_recovery_check_gets_a_slot_ahead_of_regular_candidates():
    """복구 확인이 10일 넘게 밀리면 중요한 글이 자리를 다 써도 한 자리를 받는다. 여전히 실행당 1건."""
    late = NOW - timedelta(days=11)
    overdue = {**recheck_row(900, fetched_at=NOW - timedelta(days=30)),
               "source_gone_at": late.isoformat(), "recheck_failed_at": late.isoformat()}
    urgent = [{**recheck_row(n), "first_seen": (NOW - timedelta(days=9)).isoformat()} for n in (1, 2, 3)]
    rows = urgent + [overdue, {**overdue, "id": "school/901"}]
    picked = job.recheck_candidates(rows, {r["id"] for r in urgent}, NOW)
    ids = [r["id"] for r in picked]
    assert ids[0] == "school/900" and len(ids) == 3 and "school/901" not in ids


def test_recovery_from_an_exhausted_board_does_not_block_other_recovery():
    old = NOW - timedelta(days=8)
    first = {**recheck_row(900, fetched_at=NOW - timedelta(days=20)), "source_id": "coop",
             "source_gone_at": old.isoformat(), "recheck_failed_at": (old - timedelta(hours=1)).isoformat()}
    second = {**recheck_row(901, fetched_at=NOW - timedelta(days=20)),
              "source_gone_at": old.isoformat(), "recheck_failed_at": old.isoformat()}
    picked = job.recheck_candidates([first, second], set(), NOW, {"coop": 0})
    assert [r["id"] for r in picked] == ["school/901"]


def test_failed_recovery_check_is_not_board_evidence(monkeypatch):
    old = NOW - timedelta(days=8)
    gone = {**recheck_row(900, fetched_at=NOW - timedelta(days=20)),
            "source_gone_at": old.isoformat(), "recheck_failed_at": old.isoformat()}
    cand = {**recheck_row(5), "first_seen": NOW.isoformat()}
    store, settings = setup_recheck_board(monkeypatch, [gone, cand])
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: raise_detail_http(404, url))
    health = {"school": job.BoardHealth(list_ok=None)}
    store.important = {cand["id"]}
    job.run_recheck(settings["sources"], store, settings, NOW, board_health=health)
    assert store.rows[gone["id"]]["recheck_failed_at"] != gone["recheck_failed_at"]  # 실제로 확인했다
    assert health["school"].details_failed == {cand["id"]}
    assert gone["id"] not in health["school"].details_ok


@pytest.mark.parametrize("status", [404, 503])
@pytest.mark.parametrize("list_ok", [False, True])
def test_board_wide_failure_does_not_exclude_any_notice(monkeypatch, status, list_ok):
    rows = [recheck_row(number) for number in range(1, 5)]
    store, settings = setup_recheck_board(monkeypatch, rows)
    store.important = set(store.rows)
    if not list_ok:
        monkeypatch.setattr(job, "fetch_list", lambda url, *_: raise_detail_http(status, url))
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: raise_detail_http(status, url))

    for hours in (0, 12, 24, 36, 48):
        assert job.run_collection(settings, store, NOW + timedelta(hours=hours))[1] == int(not list_ok)
    assert all(row.get("recheck_failed_at") for row in store.rows.values())
    assert all(not row.get("source_gone_at") for row in store.rows.values())
    assert all(not row.get("recheck_404_since") for row in store.rows.values())
    assert all(not row.get("recheck_5xx_count") for row in store.rows.values())


@pytest.mark.parametrize("status", [404, 503])
@pytest.mark.parametrize("peer_stays_healthy", [False, True])
def test_recheck_ignores_failures_on_runs_with_a_failed_list(monkeypatch, status, peer_stays_healthy):
    bad, peer = recheck_row(123), recheck_row(124)
    store, settings = setup_recheck_board(monkeypatch, [bad, peer])
    store.important = set(store.rows)
    monkeypatch.setattr(job, "fetch_detail",
                        lambda url, *_: raise_detail_http(status, url) if url == bad["url"] else "정상")
    job.run_collection(settings, store, NOW)
    monkeypatch.setattr(job, "fetch_list", lambda url, *_: raise_detail_http(status, url))
    if not peer_stays_healthy:
        monkeypatch.setattr(job, "fetch_detail", lambda url, *_: raise_detail_http(status, url))

    for hours in (12, 24, 36, 48):
        assert job.run_collection(settings, store, NOW + timedelta(hours=hours)) == (0, 1)
    saved = store.rows[bad["id"]]
    assert not saved.get("source_gone_at")
    assert saved.get("recheck_5xx_count", 0) == int(status == 503)
    assert bool(saved.get("recheck_404_since")) == (status == 404)
    peer_last_success = NOW + timedelta(hours=48 if peer_stays_healthy else 0)
    assert store.rows[peer["id"]]["fetched_at"] == peer_last_success.isoformat()


@pytest.mark.parametrize("peer_board", ["school", "other"])
def test_recheck_uses_later_same_board_peer_success_without_a_list(monkeypatch, peer_board):
    bad, peer = recheck_row(123), recheck_row(124, source_id=peer_board)
    store, settings = setup_recheck_board(monkeypatch, [bad, peer])
    store.important = set(store.rows)
    monkeypatch.setattr(job, "fetch_detail",
                        lambda url, *_: raise_detail_http(503, url) if url == bad["url"] else "정상")
    sources = [*settings["sources"], {**SOURCES[0], "id": "other"}]
    assert job.run_recheck(sources, store, settings, NOW) == 1
    assert store.rows[bad["id"]].get("recheck_5xx_count", 0) == int(peer_board == "school")


def test_recheck_503_requires_three_qualified_attempts_over_a_day(monkeypatch):
    bad = recheck_row(123)
    store, settings = setup_recheck_board(monkeypatch, [bad])
    store.important = {bad["id"]}
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: raise_detail_http(503, url))

    for hours, count in ((0, 1), (1, 1), (12, 2)):
        job.run_collection(settings, store, NOW + timedelta(hours=hours))
        saved = store.rows[bad["id"]]
        assert saved["recheck_5xx_count"] == count and not saved.get("source_gone_at")
    job.run_collection(settings, store, NOW + timedelta(hours=24))
    assert saved["recheck_5xx_count"] == 3
    assert saved["source_gone_at"] == (NOW + timedelta(hours=24)).isoformat()
    assert saved["body"] == bad["body"]


def test_recent_recheck_cannot_exclude_three_early_5xx_and_success_clears_streak(monkeypatch):
    bad = {**recheck_row(123), "first_seen": NOW.isoformat()}
    store, settings = setup_recheck_board(monkeypatch, [bad])
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: raise_detail_http(503, url))
    for hours in (0, 3, 6):
        job.run_collection(settings, store, NOW + timedelta(hours=hours))
    saved = store.rows[bad["id"]]
    assert saved["recheck_5xx_count"] == 3 and not saved.get("source_gone_at")

    monkeypatch.setattr(job, "fetch_detail", lambda *_: bad["body"])
    job.run_collection(settings, store, NOW + timedelta(hours=9))
    assert saved["recheck_5xx_count"] == 0 and saved["recheck_5xx_since"] is None
    assert saved["recheck_failed_at"] is None and not saved.get("source_gone_at")


@pytest.mark.parametrize("status", [None, 403, 429])
def test_non_5xx_failure_breaks_the_streak_without_excluding_the_notice(status):
    store = MemoryStore()
    row = {**recheck_row(123), "recheck_5xx_count": 2, "recheck_5xx_since": NOW.isoformat()}
    store.rows[row["id"]] = row.copy()
    job.record_recheck_failure(store, row, NOW + timedelta(hours=24), status, qualified=True)
    saved = store.rows[row["id"]]
    assert saved["recheck_5xx_count"] == 0 and saved["recheck_5xx_since"] is None
    assert not saved.get("source_gone_at")


def test_shared_board_robots_404_is_not_an_article_404(monkeypatch, capsys):
    from skku_notice import board_probe

    store = MemoryStore()
    row = recheck_row(123)
    store.rows[row["id"]] = row.copy()
    store.important = {row["id"]}
    source = {**SOURCES[0], "shared": True, "url": row["url"].split("?")[0]}
    monkeypatch.setattr(job.time, "sleep", lambda _: None)

    def fetch_robots(host, path, **_):
        assert path == "/robots.txt"
        raise board_probe.BoardProbeError("page unavailable", http_status=404)

    monkeypatch.setattr(board_probe, "_get", fetch_robots)
    job.run_recheck([source], store, SETTINGS, NOW)
    assert not store.rows[row["id"]].get("source_gone_at")
    assert capsys.readouterr().out.strip() == "school/123: 본문 다시 읽기 실패 (BoardProbeError)"


def test_recheck_pool_applies_separate_limits_for_regular_and_recovery_candidates(monkeypatch):
    older = [f"school/{number}" for number in range(201)]
    # All but the last old candidate have gone. Recent and pinned paths also filter before their limits.
    school = "school/99"
    reads = []
    recovery = {"id": "school/500", "source_gone_at": (NOW - timedelta(days=8)).isoformat()}

    def request(method, table, *, params=None, **kwargs):
        if table.startswith("rpc/"):   # DB 함수가 없는 환경: 옛 조회로 되돌린다
            raise job.StoreError("missing", missing_function=True)
        assert method == "GET"
        if table != "platform_notices":
            return SimpleNamespace(json=lambda: [{"notice_id": key} for key in older])
        if params["source_gone_at"] == "not.is.null":
            assert params["recheck_failed_at"] == "lte.2026-10-30T18:00:00+00:00"
            assert params["or"] == "(deadline.is.null,deadline.gte.2026-11-06T18:00:00+00:00)"
            assert params["order"] == "recheck_failed_at.asc,id.asc" and params["limit"] == "20"
            assert params["source_id"] == "in.(school)" and params["fetched_at"] == "not.is.null"
            assert "first_seen" not in params and "pinned" not in params
            return SimpleNamespace(json=lambda: [recovery])
        assert params["source_gone_at"] == "is.null"
        reads.append(params)
        rows = [{"id": school}] if f'"{school}"' in params.get("id", "") else []
        return SimpleNamespace(json=lambda: rows)

    store = job.NoticeStore("https://test.supabase.co", "sb_secret_fixture")
    try:
        monkeypatch.setattr(store, "_request", request)
        rows, _ = store.recheck_pool(["school"], NOW)
        assert rows == [{"id": school}, recovery]
        assert len(reads) == 4
    finally:
        store.close()


def _recheck_requests(monkeypatch, specs, important=frozenset(), deadline=None, pinned=False):
    """specs: [(article_no, first_seen_hours_ago, fetched_hours_ago)] -> requested detail URLs."""
    from dataclasses import replace
    from datetime import timedelta

    store = MemoryStore()
    store.important = set(important)
    notices = []
    for no, seen_h, fetched_h in specs:
        n = replace(NOTICE, article_no=no, pinned=pinned, title=f"공지{no}", url=f"https://www.skku.edu/notice?articleNo={no}")
        notices.append(n)
        store.rows[f"school/{no}"] = {
            "id": f"school/{no}", "source_id": "school", "article_no": no, "title": n.title,
            "category": n.category, "url": n.url, "posted_on": n.posted_on.isoformat(),
            "pinned": pinned, "deadline": deadline,
            "first_seen": (NOW - timedelta(hours=seen_h)).isoformat(),
            "fetched_at": (NOW - timedelta(hours=fetched_h)).isoformat(),
            "body": "본문", "body_html": "<p>본문</p>", "attachments": [], "images": [],
        }
    requested = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: notices)
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: requested.append(url) or "detail")
    monkeypatch.setattr(
        job, "parse_detail",
        lambda *_: SimpleNamespace(body_text="본문", body_html="<p>본문</p>", attachments=(), images=()),
    )
    job.run_collection(SETTINGS, store, NOW)
    return requested


def test_recent_notice_is_rechecked_after_three_hours(monkeypatch):
    assert len(_recheck_requests(monkeypatch, [("1", 10, 4)])) == 1


def test_non_recent_notice_is_not_rechecked_after_three_hours(monkeypatch):
    assert _recheck_requests(monkeypatch, [("1", 72, 4)]) == []


def test_recent_notice_is_preferred_over_older_due_notice(monkeypatch):
    requested = _recheck_requests(monkeypatch, [("1", 100, 30), ("2", 10, 4)])
    assert requested == ["https://www.skku.edu/notice?articleNo=2"]


def test_freshness_gate_skips_only_when_all_school_boards_were_recently_collected():
    from datetime import timedelta

    store = MemoryStore()
    store.sources["school"] = {"id": "school", "last_success_at": (NOW - timedelta(minutes=20)).isoformat()}
    assert job.recently_collected(SETTINGS, store, NOW)
    store.sources["school"]["last_success_at"] = (NOW - timedelta(minutes=25)).isoformat()
    assert not job.recently_collected(SETTINGS, store, NOW)
    store.sources["school"]["last_success_at"] = (NOW - timedelta(minutes=30)).isoformat()
    assert not job.recently_collected(SETTINGS, store, NOW)
    store.sources["school"]["last_success_at"] = (NOW + timedelta(minutes=1)).isoformat()
    assert not job.recently_collected(SETTINGS, store, NOW)
    store.sources.clear()
    assert not job.recently_collected(SETTINGS, store, NOW)


CATALOG = {
    "sources": [
        {"id": "school", "name": "학교", "kind": "skku-cms", "url": "https://www.skku.edu/notice"},
        {"id": "dept-a", "name": "A학과 공지", "kind": "skku-cms", "on_demand": True,
         "url": "https://a.skku.edu/notice.do"},
        {"id": "dept-b", "name": "B학과 공지", "kind": "skku-cms", "on_demand": True,
         "url": "https://b.skku.edu/notice.do"},
    ],
    "user_agent": "test",
    "timeout_seconds": 2,
}


def _notice(source_id, number):
    return Notice(source_id, str(number), f"공지 {number}", "학사",
                  f"https://x.skku.edu/?articleNo={number}", date(2026, 11, 6), False)


def test_catalog_boards_are_collected_only_when_someone_follows_them(monkeypatch):
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    fetched = []
    monkeypatch.setattr(job, "fetch_list", lambda url, *_: fetched.append(url) or "list")
    monkeypatch.setattr(job, "parse_list", lambda _html, source_id, _url: [_notice(source_id, 1)])
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    assert [s["id"] for s in job.collection_targets(CATALOG, set())] == ["school"]
    assert [s["id"] for s in job.collection_targets(CATALOG, {"dept-b"})] == ["school", "dept-b"]
    store = MemoryStore()
    assert job.run_collection(CATALOG, store, NOW, {"dept-b"}) == (2, 0)
    assert fetched == ["https://www.skku.edu/notice", "https://b.skku.edu/notice.do"]
    assert set(store.sources) == {"school", "dept-b"}


@pytest.mark.parametrize("snapshot_fails", [False, True], ids=["dormant-filter", "rpc-failure"])
def test_collection_targets_use_the_dormant_snapshot_when_available(snapshot_fails, monkeypatch, capsys):
    store = job.NoticeStore.__new__(job.NoticeStore)
    subscriptions = [
        {"user_id": "dormant", "source_id": "dept-a"},
        {"user_id": "dormant", "source_id": "dept-b"},
        {"user_id": "notification-only", "source_id": "dept-b"},
    ]
    requests = []

    def request(method, path, **kwargs):
        requests.append((method, path))
        if path == "rpc/dormant_user_snapshot":
            if snapshot_fails:
                raise job.StoreError("private request details")
            return SimpleNamespace(json=lambda: ["dormant"])
        if path == "rpc/subscribed_source_ids":
            raise job.StoreError("function missing", missing_function=True)   # 함수가 없는 환경
        assert path == "user_source_subscriptions"
        assert kwargs["params"]["order"] == "user_id,source_id"
        offset = int(kwargs["params"]["offset"])
        return SimpleNamespace(json=lambda: subscriptions[offset:offset + 2])

    store._request = request
    subscribed = store.subscribed_source_ids()
    assert subscribed == ({"dept-a", "dept-b"} if snapshot_fails else {"dept-b"})
    assert requests.count(("POST", "rpc/dormant_user_snapshot")) == 1
    assert capsys.readouterr().err.splitlines() == (
        ["경고: 휴면 사용자 조회 실패 (StoreError)"] if snapshot_fails else []
    )

    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda _html, source_id, _url: [_notice(source_id, 1)])
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    collected = MemoryStore()
    source_ids = {"school", *subscribed}
    assert job.run_collection(CATALOG, collected, NOW, subscribed) == (len(source_ids), 0)
    assert set(collected.sources) == source_ids


def test_resuming_an_on_demand_board_preserves_old_post_push_guards(monkeypatch):
    store = MemoryStore()
    settings = {**CATALOG, "sources": [CATALOG["sources"][1]]}
    existing = replace(_notice("dept-a", 1), posted_on=(NOW - timedelta(days=23)).date())
    unseen_old = replace(_notice("dept-a", 2), posted_on=(NOW - timedelta(days=4)).date())
    new = replace(_notice("dept-a", 3), posted_on=NOW.date())
    listing = [existing]
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: listing)
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    previous_run = NOW - timedelta(days=22)
    assert job.run_collection(settings, store, previous_run, {"dept-a"}) == (1, 0)
    assert job.run_collection(settings, store, NOW, set()) == (0, 0)
    store.sources["dept-a"]["last_success_at"] = None  # clear_dormant clears only this column.

    first_device = NOW - timedelta(minutes=1)
    listing[:] = [replace(existing, posted_on=NOW.date()), unseen_old, new]
    assert job.run_collection(settings, store, NOW, {"dept-a"}) == (3, 0)
    old_row, unseen_row, new_row = (store.rows[f"dept-a/{i}"] for i in (1, 2, 3))
    # The separate PGlite test drives the actual notice_push_eligible SQL with these input cases.
    assert datetime.fromisoformat(old_row["first_seen"]) < first_device
    assert old_row["posted_on"] == existing.posted_on.isoformat()
    assert datetime.fromisoformat(unseen_row["first_seen"]) > first_device
    assert date.fromisoformat(unseen_row["posted_on"]) < NOW.date() - timedelta(days=3)
    assert unseen_row["changed_at"] is None
    assert datetime.fromisoformat(new_row["first_seen"]) > first_device
    assert new_row["posted_on"] == NOW.date().isoformat()


def test_catalog_registration_makes_boards_subscribable_without_collecting():
    registered = []

    class Store:
        def register_sources(self, rows):
            registered.extend(rows)

    job.register_catalog(CATALOG, Store())
    assert registered == [
        {"id": "dept-a", "name": "A학과 공지", "url": "https://a.skku.edu/notice.do"},
        {"id": "dept-b", "name": "B학과 공지", "url": "https://b.skku.edu/notice.do"},
    ]


def test_detail_budget_spreads_a_first_backfill_over_several_runs(monkeypatch):
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "DETAIL_BUDGET", 3)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(
        job, "parse_list", lambda _h, source_id, _u: [_notice(source_id, n) for n in range(1, 8)]
    )
    details = []
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: details.append(url) or "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    store = MemoryStore()
    one_board = {**CATALOG, "sources": CATALOG["sources"][:1]}
    assert job.run_collection(one_board, store, NOW) == (7, 0)
    assert len(details) == 3
    assert sum(1 for row in store.rows.values() if row["fetched_at"]) == 3
    job.run_collection(one_board, store, NOW)
    assert len(details) == 6, "the next run continues with the notices that still have no body"


def test_freshness_gate_ignores_catalog_boards_nobody_follows():
    class Store:
        def source(self, source_id):
            return {"last_success_at": NOW.isoformat()} if source_id == "school" else None

    assert job.recently_collected(CATALOG, Store(), NOW) is True
    assert job.recently_collected(CATALOG, Store(), NOW, subscribed={"dept-a"}) is False


def test_a_notice_the_school_redates_keeps_its_first_seen_posting_date(monkeypatch):
    store = MemoryStore()
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "list")
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "detail")
    monkeypatch.setattr(
        job, "parse_detail",
        lambda *_: SimpleNamespace(body_text="본문", body_html="<p>본문</p>", attachments=(), images=()),
    )
    monkeypatch.setattr(job, "parse_list", lambda *_: [NOTICE])
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    assert store.rows["school/123"]["posted_on"] == "2026-11-06"
    # 학교가 글을 고쳐 목록의 날짜를 오늘로 바꿔도 처음 본 게시일을 지키고, 다른 값은 그대로 갱신한다.
    redated = Notice("school", "123", "학교 공지", "학사", NOTICE.url, date(2026, 11, 10), True)
    monkeypatch.setattr(job, "parse_list", lambda *_: [redated])
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    row = store.rows["school/123"]
    assert row["posted_on"] == "2026-11-06"
    assert row["pinned"] is True


def test_a_new_notice_uses_the_listed_date_and_a_broken_saved_date_is_replaced():
    listed = date(2026, 11, 10)
    assert job._first_posted_on({}, listed) == listed
    assert job._first_posted_on({"posted_on": None}, listed) == listed
    assert job._first_posted_on({"posted_on": "not-a-date"}, listed) == listed
    assert job._first_posted_on({"posted_on": "2026-11-06"}, listed) == date(2026, 11, 6)


def test_external_postings_also_keep_their_first_seen_date(monkeypatch):
    store = MemoryStore()
    store.rows["intern/9"] = {
        "id": "intern/9", "source_id": "intern", "article_no": "9", "title": "인턴",
        "posted_on": "2026-11-05",
        "first_seen": "2026-11-05T00:00:00+09:00", "fetched_at": "2026-11-05T01:00:00+09:00",
    }
    relisted = Notice("intern", "9", "인턴", "인턴", "https://x.test/9", date(2026, 11, 20), False)
    settings = {"sources": [SOURCES[1]], "user_agent": "test", "timeout_seconds": 2}
    monkeypatch.setitem(job.COLLECTORS, "linkareer", lambda post, now, source_id: [(relisted, None)])
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    job.run_external_collection(settings, store, NOW, post=lambda *a: None)
    assert store.rows["intern/9"]["posted_on"] == "2026-11-05"


@pytest.mark.parametrize("list_down", [False, True])
def test_external_collection_distinguishes_list_and_detail_failures(monkeypatch, list_down):
    store = MemoryStore()
    posting = replace(NOTICE, source_id="intern", url="https://x.test/123")

    def fail(*args):
        raise FetchError("failed")

    collect = fail if list_down else lambda *_: [(posting, None)]
    monkeypatch.setitem(job.COLLECTORS, "linkareer", collect)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    board_failures, detail_failures = {}, {}

    assert job.run_external_collection(
        SETTINGS, store, NOW, post=fail, failures=board_failures, detail_failures=detail_failures,
    ) == ((0, 1) if list_down else (1, 0))
    assert board_failures == ({"intern": "FetchError"} if list_down else {})
    assert detail_failures == ({} if list_down else {"intern": 1})
    assert ("intern" in store.sources) is not list_down
    if not list_down:
        assert store.sources["intern"]["last_success_at"] == NOW.isoformat()
        assert store.rows["intern/123"]["fetched_at"] is None


def test_purge_expired_calls_the_database_function_and_tolerates_odd_replies():
    from skku_notice.scheduled_collection import NoticeStore

    seen = []

    class Resp:
        def __init__(self, data):
            self._data = data

        def json(self):
            return self._data

    class Fake(NoticeStore):
        def __init__(self, reply):
            self.reply = reply

        def _request(self, method, path, **kwargs):
            seen.append((method, path, kwargs.get("json")))
            return Resp(self.reply)

    assert Fake({"notices": 3, "ocr_cache": 1}).purge_expired() == {"notices": 3, "ocr_cache": 1}
    assert seen[0] == ("POST", "rpc/purge_expired_data", {})   # 인자 없이 기본 기준을 쓴다
    assert Fake(None).purge_expired() == {}


def test_dormant_boards_lose_their_last_success_time_so_they_do_not_make_the_feed_look_stale():
    from skku_notice.scheduled_collection import NoticeStore

    seen = []

    class Fake(NoticeStore):
        def __init__(self):
            pass

        def _request(self, method, path, **kwargs):
            seen.append((method, path, kwargs.get("params"), kwargs.get("json")))

    Fake().clear_dormant(["biz-notice", "bus-notice"])
    params = {"id": "in.(biz-notice,bus-notice)", "last_success_at": "not.is.null"}
    assert seen == [("PATCH", "platform_sources", params, {"last_success_at": None})]
    seen.clear()
    Fake().clear_dormant([])
    assert seen == []   # 비울 게시판이 없으면 아무것도 하지 않는다


def test_on_demand_sync_marks_both_changes_with_short_http_timeout():
    from skku_notice.scheduled_collection import NoticeStore

    seen = []

    class Fake(NoticeStore):
        def __init__(self):
            pass

        def _request(self, method, path, **kwargs):
            seen.append((method, path, kwargs["params"], kwargs["json"], kwargs["timeout"]))

    Fake().mark_on_demand([
        {"id": "biz-notice", "on_demand": True},
        {"id": "bus-notice", "on_demand": True},
        {"id": "school", "on_demand": False},
        {"id": "default"},
    ])
    assert seen == [
        ("PATCH", "platform_sources", {"id": "in.(biz-notice,bus-notice)", "on_demand": "eq.false"},
         {"on_demand": True}, 2),
        ("PATCH", "platform_sources", {"id": "in.(school,default)", "on_demand": "eq.true"},
         {"on_demand": False}, 2),
    ]
    seen.clear()
    Fake().mark_on_demand([])
    assert seen == []


def test_old_pinned_notice_is_rechecked_once_a_day_but_other_old_notices_are_not(monkeypatch):
    # 오래된 고정 공지는 하루가 지났을 때만 다시 본다. 하루가 안 지났거나 고정이 아니면 읽지 않는다.
    assert len(_recheck_requests(monkeypatch, [("1", 500, 30)], pinned=True)) == 1
    assert _recheck_requests(monkeypatch, [("1", 500, 10)], pinned=True) == []
    assert _recheck_requests(monkeypatch, [("1", 500, 30)], pinned=False) == []


def test_pinned_recheck_only_uses_the_slots_left_after_new_and_important_notices(monkeypatch):
    specs = [("1", 10, 4), ("2", 12, 5), ("3", 14, 6), ("4", 500, 40)]   # 갓 올라온 글 셋이 세 자리를 다 쓴다
    assert len(_recheck_requests(monkeypatch, specs, pinned=True)) == 3
    assert "https://www.skku.edu/notice?articleNo=4" not in _recheck_requests(monkeypatch, specs, pinned=True)


TOLLGATE_SETTINGS = {
    "sources": [{"id": "tollgate-notice", "name": "현장실습지원센터 공지", "kind": "tollgate",
                 "on_demand": True, "url": "https://tollgate.skku.edu/main/board/notice/index.do"}],
    "user_agent": "test",
    "timeout_seconds": 2,
}


def _tollgate_notice(number, posted_on=date(2026, 11, 6)):
    return Notice("tollgate-notice", str(number), f"현장실습 {number}", None,
                  f"https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq={number:032x}",
                  posted_on, False)


def test_tollgate_reads_the_list_hourly_and_at_most_five_bodies_per_run(monkeypatch):
    from datetime import timedelta

    store = MemoryStore()
    calls = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    # 목록은 검사하고 리디렉션을 따르지 않는 strict 방식으로만 읽는다.
    monkeypatch.setattr(job, "fetch_list", lambda url, *_, **kw: kw.get("strict") and calls.append("list"))
    monkeypatch.setattr(job, "parse_list", lambda *_: [_tollgate_notice(n) for n in range(1, 9)])
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: calls.append("detail") or "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    follow = {"tollgate-notice"}
    assert job.run_collection(TOLLGATE_SETTINGS, store, NOW, follow) == (8, 0)
    assert calls == ["list"] + ["detail"] * 5
    # 본문을 받은 다섯 건만 저장한다(나머지는 다음 실행에서 본문과 함께 저장).
    assert len(store.rows) == 5 and all(r.get("fetched_at") for r in store.rows.values())

    calls.clear()  # 30분 뒤 실행은 목록을 다시 읽지 않는다.
    assert job.run_collection(TOLLGATE_SETTINGS, store, NOW + timedelta(minutes=30), follow) == (0, 0)
    assert calls == []

    calls.clear()  # 한 시간 뒤에는 남은 세 건의 본문을 받는다.
    assert job.run_collection(TOLLGATE_SETTINGS, store, NOW + timedelta(minutes=60), follow) == (8, 0)
    assert calls == ["list"] + ["detail"] * 3


def test_tollgate_rechecks_share_the_five_body_limit(monkeypatch):
    from datetime import timedelta

    store = MemoryStore()
    read = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: read.append(url) or "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    old = (NOW - timedelta(hours=13)).isoformat()
    for n in range(1, 4):
        notice = _tollgate_notice(n)
        store.rows[f"tollgate-notice/{n}"] = {
            "id": f"tollgate-notice/{n}", "source_id": "tollgate-notice", "article_no": str(n),
            "url": notice.url,
            "fetched_at": old, "first_seen": old, "body": "본문", "body_html": "<p>본문</p>",
            "attachments": [], "images": []}
        store.important.add(f"tollgate-notice/{n}")
    sources = TOLLGATE_SETTINGS["sources"]
    assert job.run_recheck(sources, store, TOLLGATE_SETTINGS, NOW, {"tollgate-notice": 1}) == 1
    assert len(read) == 1
    assert job.run_recheck(sources, store, TOLLGATE_SETTINGS, NOW, {"tollgate-notice": 0}) == 0


def test_exhausted_tollgate_rows_do_not_take_other_boards_recheck_slots(monkeypatch):
    from datetime import timedelta

    store = MemoryStore()
    read = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: read.append(url) or "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    older, old = (NOW - timedelta(hours=20)).isoformat(), (NOW - timedelta(hours=13)).isoformat()
    for n in range(1, 4):
        store.rows[f"tollgate-notice/{n}"] = {
            "id": f"tollgate-notice/{n}", "source_id": "tollgate-notice", "article_no": str(n),
            "url": _tollgate_notice(n).url, "fetched_at": older, "first_seen": older}
        store.rows[f"school/{n}"] = {
            "id": f"school/{n}", "source_id": "school", "article_no": str(n),
            "url": f"https://www.skku.edu/notice?articleNo={n}", "fetched_at": old, "first_seen": old}
    store.important.update(store.rows)
    sources = [*TOLLGATE_SETTINGS["sources"], SOURCES[0]]
    assert job.run_recheck(sources, store, TOLLGATE_SETTINGS, NOW, {"tollgate-notice": 0}) == 3
    assert all("www.skku.edu" in url for url in read)


def test_tollgate_limit_fills_remaining_recheck_slots_with_other_boards(monkeypatch):
    from datetime import timedelta

    store = MemoryStore()
    read = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: read.append(url) or "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    older, old = (NOW - timedelta(hours=20)).isoformat(), (NOW - timedelta(hours=13)).isoformat()
    for n in range(1, 4):
        store.rows[f"tollgate-notice/{n}"] = {
            "id": f"tollgate-notice/{n}", "source_id": "tollgate-notice", "article_no": str(n),
            "url": _tollgate_notice(n).url, "fetched_at": older, "first_seen": older}
        store.rows[f"school/{n}"] = {
            "id": f"school/{n}", "source_id": "school", "article_no": str(n),
            "url": f"https://www.skku.edu/notice?articleNo={n}", "fetched_at": old, "first_seen": old}
    store.important.update(store.rows)
    sources = [*TOLLGATE_SETTINGS["sources"], SOURCES[0]]
    left = {"tollgate-notice": 1}
    assert job.run_recheck(sources, store, TOLLGATE_SETTINGS, NOW, left) == 3
    assert sum("tollgate" in url for url in read) == 1 and left == {"tollgate-notice": 0}


def test_tollgate_fetches_newest_bodies_first_and_title_changes_still_wait(monkeypatch):
    from dataclasses import replace
    from datetime import timedelta

    store = MemoryStore()
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_, **__: "list")
    listed = [_tollgate_notice(n, date(2026, 11, n)) for n in range(1, 8)]  # 1일이 가장 오래된 글
    monkeypatch.setattr(job, "parse_list", lambda *_: list(listed))
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    follow = {"tollgate-notice"}
    job.run_collection(TOLLGATE_SETTINGS, store, NOW, follow)
    assert sorted(store.rows) == sorted(f"tollgate-notice/{n}" for n in range(3, 8))

    # 저장된 다섯 건의 제목이 모두 바뀌고 새 글 두 건이 남았다: 한도 5건은 새 글(2·1)이 먼저 쓰고
    # 남은 3건은 최신 저장 글(7·6·5)에 쓴다. 본문을 못 받은 저장 글(4·3)은 제목만 바꿔
    # 본문 없이 두고 다음에 받는다.
    listed[:] = [replace(n, title=f"바뀐 {n.article_no}") if int(n.article_no) >= 3 else n for n in listed]
    job.run_collection(TOLLGATE_SETTINGS, store, NOW + timedelta(hours=1), follow)
    assert all(store.rows[f"tollgate-notice/{n}"]["fetched_at"] for n in (1, 2, 5, 6, 7))
    assert all(store.rows[f"tollgate-notice/{n}"]["fetched_at"] is None for n in (3, 4))
    assert all(store.rows[f"tollgate-notice/{n}"]["title"] == f"바뀐 {n}" for n in range(3, 8))


def test_tollgate_new_notice_whose_body_fails_is_not_stored_and_new_notices_go_first(monkeypatch):
    from datetime import timedelta

    store = MemoryStore()
    read = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_, **__: "list")
    listed = [_tollgate_notice(n, date(2026, 11, n)) for n in range(1, 8)]
    monkeypatch.setattr(job, "parse_list", lambda *_: list(listed))
    broken = {_tollgate_notice(n).url for n in (6, 7)}

    def detail(url, *_):
        read.append(url)
        if url in broken:
            raise FetchError("down")
        return "detail"

    monkeypatch.setattr(job, "fetch_detail", detail)
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    follow = {"tollgate-notice"}
    job.run_collection(TOLLGATE_SETTINGS, store, NOW, follow)
    # 7·6은 본문 실패라 저장하지 않고, 5·4·3만 본문과 함께 저장된다.
    assert sorted(store.rows) == sorted(f"tollgate-notice/{n}" for n in (3, 4, 5))
    assert all(r["fetched_at"] for r in store.rows.values())
    read.clear()
    job.run_collection(TOLLGATE_SETTINGS, store, NOW + timedelta(hours=1), follow)
    # 저장되지 않은 새 글(7·6·2·1)이 먼저 한도를 쓴다.
    assert read == [_tollgate_notice(n).url for n in (7, 6, 2, 1)]
    assert sorted(store.rows) == sorted(f"tollgate-notice/{n}" for n in (1, 2, 3, 4, 5))


def test_tollgate_skips_notices_the_database_already_deleted(monkeypatch):
    store = MemoryStore()
    store.tombstones = {"tollgate-notice/1"}
    read = []
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_, **__: "list")
    listed = [_tollgate_notice(n, date(2026, 11, n)) for n in (1, 2)]
    monkeypatch.setattr(job, "parse_list", lambda *_: listed)
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: read.append(url) or "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    job.run_collection(TOLLGATE_SETTINGS, store, NOW, {"tollgate-notice"})
    assert read == [_tollgate_notice(2).url] and sorted(store.rows) == ["tollgate-notice/2"]


def test_tollgate_keeps_collecting_when_the_deleted_notice_lookup_fails(monkeypatch):
    store = MemoryStore()

    def fail(*_):
        raise job.StoreError("down")

    store.deleted_numbers = fail
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_, **__: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: [_tollgate_notice(1)])
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    assert job.run_collection(TOLLGATE_SETTINGS, store, NOW, {"tollgate-notice"}) == (1, 0)
    assert "tollgate-notice/1" in store.rows


def test_sync_paused_only_patches_rows_whose_flag_differs():
    store = job.NoticeStore.__new__(job.NoticeStore)   # 요청만 가로챈다
    sent = []
    store._request = lambda method, path, **kw: sent.append((method, path, kw["params"], kw["json"]))
    store.sync_paused(["jasoseol-intern"])
    assert sent == [
        ("PATCH", "platform_sources",
         {"id": "in.(jasoseol-intern)", "paused": "is.false"}, {"paused": True}),
        ("PATCH", "platform_sources",
         {"id": "not.in.(jasoseol-intern)", "paused": "is.true"}, {"paused": False}),
    ]
    sent.clear()
    store.sync_paused([])
    assert sent == [("PATCH", "platform_sources", {"paused": "is.true"}, {"paused": False})]


@pytest.mark.parametrize("listed", [True, False])
def test_an_extended_old_posting_gets_its_purged_body_back(monkeypatch, listed):
    """본문을 지운 뒤 마감이 연장된 글은 45일이 넘었어도 다시 받는다. 상한은 그대로다."""
    store = MemoryStore()
    later, earlier = "2026-11-30T23:59:00+09:00", "2026-11-07T01:00:00+09:00"

    def saved(number, **values):
        store.rows[f"intern/{number}"] = {
            "id": f"intern/{number}", "source_id": "intern", "article_no": number, "title": "인턴",
            "category": "인턴", "url": f"https://x.test/{number}", "posted_on": "2026-08-01", "pinned": False,
            "first_seen": "2026-08-01T00:00:00+09:00", "fetched_at": None, "deadline": later, **values}

    purged = "2026-09-01T00:00:00+09:00"
    for n in range(1, 8):
        saved(str(n), body_purged_at=purged)
    saved("8", body_purged_at=purged, deadline=earlier)   # 마감이 지남(오늘 새벽)
    saved("9")                                            # 비운 적 없는 옛 글

    def collect(post, now, source_id):
        rows = list(store.rows.values()) if listed else []
        return [(Notice("intern", r["article_no"], "인턴", "인턴", r["url"], date(2026, 8, 1), False),
                 r["deadline"]) for r in rows]

    monkeypatch.setitem(job.COLLECTORS, "linkareer", collect)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "parse_linkareer_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    asked = []
    settings = {"sources": [SOURCES[1]], "user_agent": "test", "timeout_seconds": 2}
    job.run_external_collection(settings, store, NOW,
                                post=lambda _u, query, _h: asked.append(query["variables"]["id"]))
    assert len(asked) == job.EXTERNAL_DETAILS_PER_RUN == 5
    assert set(asked) <= {str(n) for n in range(1, 8)}
    assert all(store.rows[f"intern/{n}"]["fetched_at"] == NOW.isoformat() for n in asked)


def test_a_failing_extended_posting_is_tried_once_a_day_and_new_postings_go_first(monkeypatch):
    store = MemoryStore()

    def saved(number, **values):
        store.rows[f"intern/{number}"] = {
            "id": f"intern/{number}", "source_id": "intern", "article_no": number, "title": "인턴",
            "category": "인턴", "url": f"https://x.test/{number}", "posted_on": "2026-08-01", "pinned": False,
            "first_seen": "2026-08-01T00:00:00+09:00", "fetched_at": None, "deadline": None, **values}

    for n in range(1, 6):
        saved(str(n), body_purged_at="2026-09-01T00:00:00+09:00", posted_on="2026-11-06")
    fresh: list[str] = []

    def collect(post, now, source_id):
        return [(Notice("intern", n, "인턴", "인턴", f"https://x.test/{n}", date(2026, 11, 1), False), None)
                for n in fresh]

    def parse(_data, number, _url):
        if number.startswith("10"):
            return SimpleNamespace(body_text="본문", body_html="<p>본문</p>", attachments=(), images=())
        raise job.ParseError("gone")

    monkeypatch.setitem(job.COLLECTORS, "linkareer", collect)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "parse_linkareer_detail", parse)
    settings = {"sources": [SOURCES[1]], "user_agent": "test", "timeout_seconds": 2}

    def run(hours):
        asked = []
        job.run_external_collection(settings, store, NOW + timedelta(hours=hours),
                                    post=lambda _u, query, _h: asked.append(query["variables"]["id"]))
        return asked

    assert sorted(run(0)) == ["1", "2", "3", "4", "5"]
    assert run(1) == []                      # 실패한 글은 같은 날 다시 요청하지 않는다
    assert sorted(run(24)) == ["1", "2", "3", "4", "5"]
    # 하루가 지나 다시 차례가 된 연장 글이 있어도 새 글(게시일이 더 옛날이어도)이 먼저 자리를 받는다.
    fresh[:] = ["101", "102", "103", "104"]
    asked = run(48)
    assert asked[:4] == ["101", "102", "103", "104"] and len(asked) == 5


def _school_run(monkeypatch, store, numbers):
    read: list[str] = []
    base = "https://www.skku.edu/notice?articleNo="
    listed = [replace(NOTICE, article_no=n, url=base + n) for n in numbers]
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "fetch_list", lambda *_, **__: "list")
    monkeypatch.setattr(job, "parse_list", lambda *_: list(listed))
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: read.append(url.rsplit("=", 1)[1]) or "detail")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    return read


def test_school_board_skips_notices_the_database_already_deleted(monkeypatch):
    store = MemoryStore()
    store.tombstones = {"school/1", "school/2"}
    read = _school_run(monkeypatch, store, ("1", "2", "3"))
    monkeypatch.setattr(job, "DETAIL_BUDGET", 1)   # 지운 글이 본문 한도를 쓰면 3번을 못 읽는다
    job.run_collection(SETTINGS, store, NOW)
    assert read == ["3"]
    written = [row["id"] for table, rows in store.writes if table == "platform_notices" for row in rows]
    assert written == ["school/3"]


def test_deleted_notice_lookup_asks_only_for_unsaved_numbers_once_per_board(monkeypatch):
    store = MemoryStore()
    asked: list[list[str]] = []

    def deleted(_source_id, numbers):
        asked.append(sorted(numbers))
        return set()

    store.deleted_numbers = deleted
    _school_run(monkeypatch, store, ("1", "2"))
    job.run_collection(SETTINGS, store, NOW)
    assert asked == [["1", "2"]]
    asked.clear()
    job.run_collection(SETTINGS, store, NOW)   # 저장된 글뿐이면 조회하지 않는다
    assert asked == []


@pytest.mark.parametrize("error", [job.StoreError("down"), ValueError("invalid notice id")])
def test_school_board_keeps_collecting_when_the_deleted_notice_lookup_fails(monkeypatch, error):
    store = MemoryStore()

    def fail(*_):
        raise error

    store.deleted_numbers = fail
    read = _school_run(monkeypatch, store, ("1",))
    assert job.run_collection(SETTINGS, store, NOW) == (1, 0)
    assert read == ["1"] and "school/1" in store.rows


def test_deleted_notice_lookup_hitting_402_stops_before_reading_bodies(monkeypatch):
    store = MemoryStore()

    def restricted(*_):
        store.restricted = True
        raise job.StoreError("restricted")

    store.deleted_numbers = restricted
    read = _school_run(monkeypatch, store, ("1",))
    assert job.run_collection(SETTINGS, store, NOW) == (0, 1)
    assert read == [] and not store.rows


def test_external_collection_skips_postings_the_database_already_deleted(monkeypatch):
    store = MemoryStore()
    store.tombstones = {"intern/1"}
    postings = [(replace(NOTICE, source_id="intern", article_no=n, url=f"https://x.test/{n}",
                         posted_on=date(2026, 11, 6)), None) for n in ("1", "2")]
    monkeypatch.setitem(job.COLLECTORS, "linkareer", lambda *_: postings)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "parse_linkareer_detail", lambda *_: SimpleNamespace(
        body_text="본문", body_html="<p>본문</p>", attachments=(), images=()))
    asked = []
    job.run_external_collection(SETTINGS, store, NOW,
                                post=lambda _u, query, _h: asked.append(query["variables"]["id"]))
    assert asked == ["2"] and sorted(store.rows) == ["intern/2"]
