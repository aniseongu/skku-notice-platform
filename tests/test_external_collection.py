from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from skku_notice import jasoseol_relay
from skku_notice import scheduled_collection as collection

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


class MemoryStore:
    def __init__(self, sources=None, notices=None):
        self.sources = sources or {}
        self.rows = notices or {}
        self.upserts = []

    def source(self, source_id):
        return self.sources.get(source_id)

    def notices(self, source_id, numbers):
        keys = [f"{source_id}/{n}" for n in numbers]
        return {key: self.rows[key] for key in keys if key in self.rows}

    def fetched_external_numbers(self, source_id, limit=300):
        return [r["article_no"] for r in self.rows.values()
                if r["source_id"] == source_id and r.get("fetched_at")]

    def unfetched_external(self, source_id, limit=50):
        return [r for r in self.rows.values() if r["source_id"] == source_id and not r.get("fetched_at")]

    def upsert(self, table, rows):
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


def test_jasoseol_is_active_in_the_real_config_with_relay_settings():
    import yaml
    config = yaml.safe_load((Path(__file__).parents[1] / "config" / "sources.yaml").read_text())
    assert collection.paused_sources(config) == []
    source = next(s for s in config["sources"] if s["id"] == "jasoseol-intern")
    assert source["relay"]["workflow"] == "jasoseol-relay.yml"
    assert source["relay"]["enabled"] is False
    assert jasoseol_relay.relay_enabled(source) is False
    assert jasoseol_relay.relay_enabled({**source, "relay": {**source["relay"], "enabled": True}}) is True
    assert jasoseol_relay.load_config(source, {jasoseol_relay.TOKEN_ENV: "t"}) is None
    cfg = jasoseol_relay.load_config({**source, "relay": {**source["relay"], "enabled": True}},
                                     {jasoseol_relay.TOKEN_ENV: "t"})
    assert cfg is not None and cfg.workflow == "jasoseol-relay.yml"


JSS_DIRECT = {"id": "jasoseol-intern", "kind": "jasoseol", "name": "자소설닷컴", "url": "https://jasoseol.com/recruit",
              "external": True, "relay": {"enabled": False, "repo": "o/r", "workflow": "jasoseol-relay.yml"}}


def _direct_setup(monkeypatch):
    calls = {"stdlib_post": 0, "stdlib_detail": 0, "httpx_post": 0}

    def stdlib_post(url, body, agent, timeout, headers=None):
        calls["stdlib_post"] += 1
        return {"employment": []}

    def stdlib_detail(url, agent, timeout):
        calls["stdlib_detail"] += 1
        return "<html></html>"

    def httpx_post(url, body, agent, timeout, headers=None):
        calls["httpx_post"] += 1
        return fake_post(count=1)(url, body, headers)

    monkeypatch.setattr(collection, "fetch_json_post_stdlib", stdlib_post)
    monkeypatch.setattr(collection, "fetch_detail_stdlib", stdlib_detail)
    monkeypatch.setattr(collection, "fetch_json_post", httpx_post)
    return calls


def test_relay_off_skip_mode_collects_jasoseol_directly_with_stdlib(monkeypatch):
    calls = _direct_setup(monkeypatch)
    settings = {**SETTINGS, "sources": [JSS_DIRECT, SETTINGS["sources"][1]]}
    store = MemoryStore()
    collection.run_external_collection(settings, store, NOW, jasoseol="skip")
    assert calls["stdlib_post"] == 1 and calls["httpx_post"] >= 1
    assert "jasoseol-intern" in store.sources and "linkareer-intern" in store.sources


def test_relay_off_only_mode_does_nothing(monkeypatch):
    calls = _direct_setup(monkeypatch)
    settings = {**SETTINGS, "sources": [JSS_DIRECT, SETTINGS["sources"][1]]}
    store = MemoryStore()
    assert collection.run_external_collection(settings, store, NOW, jasoseol="only") == (0, 0)
    assert calls == {"stdlib_post": 0, "stdlib_detail": 0, "httpx_post": 0}
    assert store.sources == {}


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
