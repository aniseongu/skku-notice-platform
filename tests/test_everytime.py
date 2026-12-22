# ruff: noqa: E501
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from skku_notice import everytime as et
from skku_notice import scheduled_collection as job

KST = ZoneInfo("Asia/Seoul")
NOW = datetime(2026, 12, 22, 12, tzinfo=KST)
CLUBS = [{"id": 9, "name": "패거리", "kind": "central"}, {"id": 8, "name": "한마음 선교회", "kind": "central", "flagged": "religion"}]


def art(i, title, text="", created="2026-12-22 09:00:00", cat=None):
    extra = f' category="{cat or ""}" user_id="777" user_nickname="익명닉" user_type="0" comment="0" posvote="0"'

    esc = lambda v: v.replace("&", "&amp;").replace('"', "&quot;")  # noqa: E731
    return f'<article id="{i}" title="{esc(title)}" text="{esc(text)}" created_at="{created}"{extra} />'


def xml(*items):
    return ("<?xml version='1.0' encoding='UTF-8'?><response><moim id='1' name='가짜'/>" + "".join(items) + "</response>").encode()


class FakeClient:
    def __init__(self, lists, bodies=None):
        self.lists, self.bodies, self.calls = lists, bodies or {}, []

    def board(self, board_id):
        self.calls.append(("list", board_id))
        return et.parse_articles(self.lists[board_id], board_id)

    def body(self, article):
        self.calls.append(("body", article.id))
        return et.parse_body(self.bodies[article.id])


class Store:
    def __init__(self, seen=()):
        self.seen, self.asked = set(seen), []

    def club_seen_posts(self, ids):
        self.asked.append(list(ids))
        return {i for i in ids if i in self.seen}

    school: list = []
    school_calls = 0

    def club_school_candidates(self, low, high):
        self.school_calls += 1
        return self.school


BOARDS = [{"id": "418760"}, {"id": "375129"}]


def run(client, store=None, boards=BOARDS, clubs=CLUBS):
    sleeps = []
    rows = et.collect(client, store or Store(), NOW, boards, clubs, sleep=sleeps.append)
    return rows, sleeps


def test_parse_list_and_body():
    items = et.parse_articles(xml(art(11, "신입 부원 모집", "본문 앞부분", cat="연합"), art("x", "번호 오류")), "418760")
    assert [(a.id, a.board, a.category) for a in items] == [("11", "418760", "연합")]
    body = et.parse_body(xml(art(11, "제목", "전체 본문")) )
    assert body == "전체 본문"


@pytest.mark.parametrize("code", ["0", "-100", "-300", "-400"])
def test_error_codes_are_session_errors(code):
    with pytest.raises(et.EverytimeSessionError):
        et.parse_articles(f"<response>{code}</response>".encode(), "1")


def test_bad_xml_is_ordinary_error():
    with pytest.raises(et.EverytimeError) as info:
        et.parse_articles(b"not xml", "1")
    assert not isinstance(info.value, et.EverytimeSessionError)


def test_redirect_to_account_host_is_session_error(monkeypatch):
    from urllib.error import HTTPError
    client = et.Client("etsid=fake; x-et-device=fake")

    def boom(*_a, **_k):
        raise HTTPError("https://api.everytime.kr/x", 302, "Found", {}, None)
    monkeypatch.setattr(client.opener, "open", boom)
    with pytest.raises(et.EverytimeSessionError):
        client.post("/find/board/article/list", {}, referer="https://everytime.kr/1")


def test_stop_at_first_seen_and_one_seen_query_per_board():
    lists = {"418760": xml(art(30, "새 동아리 부원 모집 ~12/30"), art(29, "이미 본 동아리 부원 모집 ~12/30"), art(28, "더 오래된 동아리 부원 모집 ~12/30")),
             "375129": xml()}
    store = Store(seen={"29"})
    rows, sleeps = run(FakeClient(lists), store)
    assert [r["origin_post_id"] for r in rows] == ["30"]
    assert store.asked == [["30", "29", "28"]]
    assert sleeps and all(s >= 0 for s in sleeps)


def test_only_recruitment_posts_and_row_shape_without_body_fetch():
    lists = {"418760": xml(art(5, "점심 같이 먹을 사람", "아무 글"), art(6, "[패거리] 신입 부원 모집 ~12/30", "지원: https://forms.gle/abc123 문의 010-1234-5678 a@b.com 오픈채팅 https://open.kakao.com/o/xyz")),
             "375129": xml()}
    client = FakeClient(lists)
    rows, _ = run(client)
    assert len(rows) == 1 and ("body", "6") not in client.calls
    row = rows[0]
    assert row["origin"] == "everytime" and row["origin_post_id"] == row["article_no"] == "6"
    assert row["url"] == "https://everytime.kr/418760/v/6" and row["club_id"] == 9 and row["category"] == "central"
    assert row["deadline"].startswith("2026-12-30") and row["apply_url"] == "https://forms.gle/abc123"
    dump = str(row)
    assert "010" not in dump and "@" not in dump and "kakao" not in dump and "아무 글" not in dump
    assert "777" not in dump and "익명닉" not in dump and "user" not in dump
    assert row["body"] == "모집 기간 12.30 · 지원 링크 있음".replace("모집 기간 12.30", "모집 마감 12.30")


def test_kakao_and_non_form_links_never_become_apply_url():
    assert et.apply_link("https://open.kakao.com/o/abc https://example.com/x") is None
    assert et.apply_link("링크 https://docs.google.com/forms/d/e/abc/viewform.") == "https://docs.google.com/forms/d/e/abc/viewform"


def test_federation_from_board_category_and_cues_and_flag():
    lists = {"418760": xml(art(1, "연합 동아리 부원 모집 ~12/30", cat="교내"),
                           art(2, "보드게임 동아리 부원 모집 ~12/30", cat="연합"),
                           art(3, "보드게임 동아리 부원 모집 ~12/30", cat="교내"),
                           art(4, "기독교 동아리 부원 모집 ~12/30", cat="교내")),
             "375129": xml()}
    rows, _ = run(FakeClient(lists))
    got = {r["origin_post_id"]: (r["category"], r["flagged"]) for r in rows}
    assert got["1"] == ("federation", None) and got["2"] == ("federation", None)
    assert got["3"] == ("unknown", None) and got["4"] == ("unknown", "religion")


def test_body_fetched_only_without_dates_capped_at_five_then_discarded():
    items = [art(100 + i, f"동아리 {i} 부원 모집") for i in range(7)] + [art(200, "다른 동아리 부원 모집 ~12/30")]
    bodies = {str(100 + i): xml(art(100 + i, "x", "모집 12.07~12.20 구글폼 https://forms.gle/zz 회장 010-0000-0000")) for i in range(7)}
    client = FakeClient({"418760": xml(*items), "375129": xml()}, bodies)
    rows, _ = run(client)
    fetched = [c for c in client.calls if c[0] == "body"]
    assert len(fetched) == 5 and len(rows) == 6   # 본문 몫이 없는 둘은 저장하지 않고 다음 실행으로 미룬다
    first = next(r for r in rows if r["origin_post_id"] == "100")
    assert first["deadline"].startswith("2026-12-20") and first["apply_url"] == "https://forms.gle/zz"
    assert first["body"] == "모집 기간 12.07~12.20 · 지원 링크 있음" and "010" not in str(first)
    assert {r["origin_post_id"] for r in rows} == {"100", "101", "102", "103", "104", "200"}


def test_request_budget_two_lists_and_session_error_stops():
    class Dead(FakeClient):
        def board(self, board_id):
            self.calls.append(("list", board_id))
            raise et.EverytimeSessionError("x")
    client = Dead({})
    with pytest.raises(et.EverytimeSessionError):
        run(client)
    assert client.calls == [("list", "418760")]    # 재시도·다음 게시판 요청 없음
    ok = FakeClient({"418760": xml(), "375129": xml()})
    run(ok, boards=BOARDS + [{"id": "3"}])
    assert [c for c in ok.calls if c[0] == "list"] == [("list", "418760"), ("list", "375129")]


def test_missing_cookie_env_is_skipped(monkeypatch):
    monkeypatch.delenv(et.COOKIE_ENV, raising=False)
    assert et.client_from_env() is None
    monkeypatch.setenv(et.COOKIE_ENV, "x-et-device=only")
    assert et.client_from_env() is None
    monkeypatch.setenv(et.COOKIE_ENV, "etsid=a; x-et-device=b")
    assert et.client_from_env() is not None


class ClubStore(Store):
    restricted = False

    def __init__(self):
        super().__init__()
        self.state, self.saved, self.touched = {}, [], None

    def club_state(self, key):
        return self.state.get(key)

    def set_club_state(self, key, stamp):
        self.state[key] = datetime.fromisoformat(stamp)

    failures: list = []

    def set_club_failure(self, kind, stamp):
        self.failures = [*self.failures, kind]

    def club_names(self):
        return CLUBS

    def club_upsert_posts(self, rows):
        self.saved.append(rows)
        return len(rows)

    def touch_club_sources(self, stamp):
        self.touched = stamp


SETTINGS = {"user_agent": "t", "timeout_seconds": 1, "request_gap_seconds": 0,
            "clubs": {"everytime": {"boards": BOARDS}}}


def test_run_club_collection_hourly_gate_and_one_upsert(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)
    lists = {"418760": xml(art(6, "[패거리] 신입 부원 모집 ~12/30")), "375129": xml()}
    store, failures = ClubStore(), {}
    client = FakeClient(lists)
    assert job.run_club_collection(SETTINGS, store, NOW, failures=failures, everytime_client=client) == 0
    assert len(store.saved) == 1 and [r["origin"] for r in store.saved[0]] == ["everytime"] and "everytime-club" in store.state
    client2 = FakeClient(lists)
    job.run_club_collection(SETTINGS, store, NOW, failures=failures, everytime_client=client2)
    assert client2.calls == []   # 한 시간 안에는 다시 요청하지 않는다


def test_run_club_collection_session_failure_is_recorded_without_stamp(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)

    class Dead(FakeClient):
        def board(self, board_id):
            self.calls.append(("list", board_id))
            raise et.EverytimeSessionError("x")
    store, failures, client = ClubStore(), {}, Dead({})
    assert job.run_club_collection(SETTINGS, store, NOW, failures=failures, everytime_client=client) == 1
    assert failures == {"everytime-club": "EverytimeSession"} and "everytime-club" not in store.state
    assert client.calls == [("list", "418760")]


def test_run_club_collection_without_cookie_is_quiet(monkeypatch, capsys):
    monkeypatch.delenv(et.COOKIE_ENV, raising=False)
    store, failures = ClubStore(), {}
    assert job.run_club_collection(SETTINGS, store, NOW, failures=failures) == 0
    assert failures == {} and "쿠키가 없어" in capsys.readouterr().out


def test_school_dup_key_uses_one_candidate_fetch_and_requires_club_name_and_matching_deadline():
    lists = {"418760": xml(art(6, "[패거리] 신입 부원 모집 ~12/30"), art(7, "다른 동아리 부원 모집 ~12/30"),
                           art(8, "[패거리] 신입 부원 모집 ~1/15", created="2026-12-22 10:00:00")), "375129": xml()}
    store = Store()
    store.school = [
        {"id": "a/1", "title": "패거리 동아리 신입 부원 모집 안내", "dup_key": "s:패거리", "deadline": "2026-12-30T14:59:00+00:00", "posted_on": "2026-12-20"},
        {"id": "a/2", "title": "패거리 동아리 신입 부원 모집 안내", "dup_key": "s:old", "deadline": None, "posted_on": "2026-12-01"},
    ]
    rows, _ = run(FakeClient(lists), store)
    by = {r["origin_post_id"]: r for r in rows}
    assert by["6"]["dup_key"] == "s:패거리"
    assert "dup_key" not in by["7"] and "dup_key" not in by["8"]   # 마감이 다르면 다른 모집 차수
    assert store.school_calls == 1                                  # 글마다 요청하지 않는다


def test_category_names_from_real_shape_and_no_user_fields_stored():
    lists = {"418760": xml(art(1, "보드 동아리 부원 모집 ~12/30", cat="연합"), art(2, "보드 동아리 부원 모집 ~12/30", cat="교내"),
                           art(3, "보드 동아리 부원 모집 ~12/30", cat="")), "375129": xml()}
    rows, _ = run(FakeClient(lists))
    got = {r["origin_post_id"]: r["category"] for r in rows}
    assert got == {"1": "federation", "2": "unknown", "3": "unknown"}
    assert all("user" not in str(r) and "익명닉" not in str(r) for r in rows)


@pytest.mark.parametrize("url", ["https://forms.gle@evil.com/x", "https://docs.google.com.evil.com/forms/x",
                                 "https://docs.google.com/forms/../url?q=x", "https://naver.me/x", "http://forms.gle/x",
                                 "https://forms.gle:8443/x", "https://user:pw@forms.gle/x", "https://docs.google.com/document/d/1"])
def test_apply_url_rejects_escapes(url):
    assert not et.allowed_apply_url(url) and et.apply_link(f"지원 {url}") is None


@pytest.mark.parametrize("url", ["https://forms.gle/abc", "https://docs.google.com/forms/d/e/1/viewform", "https://tally.so/r/x",
                                 "https://a.typeform.com/to/x", "https://forms.office.com/r/x", "https://form.naver.com/response/x"])
def test_apply_url_accepts_forms(url):
    assert et.allowed_apply_url(url)


def test_title_never_keeps_links_phone_or_email():
    lists = {"418760": xml(art(9, "동아리 부원 모집 ~12/30 https://open.kakao.com/o/abc 010-1234-5678 a@b.com")), "375129": xml()}
    (row,), _ = run(FakeClient(lists))
    assert row["title"] == "동아리 부원 모집 ~12/30"


def test_undated_post_past_body_budget_is_left_unsaved_and_unseen():
    items = [art(300 + i, f"동아리 {i} 부원 모집") for i in range(6)]
    bodies = {str(300 + i): xml(art(300 + i, "x", "모집 12.07~12.20")) for i in range(6)}
    rows, _ = run(FakeClient({"418760": xml(*items), "375129": xml()}, bodies))
    assert len(rows) == 5 and "305" not in {r["origin_post_id"] for r in rows}


def test_session_failure_stamps_six_hour_backoff(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)

    class Dead(FakeClient):
        def board(self, board_id):
            raise et.EverytimeSessionError("x")
    store = ClubStore()
    job.run_club_collection(SETTINGS, store, NOW, failures={}, everytime_client=Dead({}))
    assert "everytime-club-backoff" in store.state
    again = FakeClient({"418760": xml(), "375129": xml()})
    job.run_club_collection(SETTINGS, store, NOW, failures={}, everytime_client=again)
    assert again.calls == []


# ── 관리자 화면이 저장한 세션(ops_secrets) ──
SESSION_KEY = "a2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2s"
COOKIE = "etsid=SECRETSID123; x-et-device=DEV456"


def sealed(cookie=COOKIE, key=SESSION_KEY):
    from skku_notice.byok_crypto import encrypt_api_key
    return encrypt_api_key(key, et.SESSION_AAD, cookie, b"\x01" * 12)


class SecretStore(ClubStore):
    def __init__(self, stored=None, boom=False):
        super().__init__()
        self.stored, self.boom, self.reads = stored, boom, 0

    def ops_secret(self, name):
        self.reads += 1
        assert name == "everytime"
        if self.boom:
            raise job.StoreError("x")
        return self.stored


def test_stored_session_is_decrypted_and_preferred_over_env(monkeypatch):
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    monkeypatch.setenv(et.COOKIE_ENV, "etsid=FROMENV")
    client = job.resolve_everytime_client(SecretStore(sealed()))
    assert client.cookie_header == COOKIE


def test_falls_back_to_env_when_no_row_wrong_key_garbage_or_store_error(monkeypatch, capsys):
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    monkeypatch.setenv(et.COOKIE_ENV, "etsid=FROMENV")
    for store in (SecretStore(None), SecretStore("garbage"), SecretStore(sealed(key="b" * 43)), SecretStore(boom=True)):
        assert job.resolve_everytime_client(store).cookie_header == "etsid=FROMENV"
    out = capsys.readouterr().out
    assert "SECRETSID123" not in out and "FROMENV" not in out


def test_no_session_key_means_no_database_read(monkeypatch):
    monkeypatch.delenv(et.SESSION_KEY_ENV, raising=False)
    monkeypatch.delenv(et.COOKIE_ENV, raising=False)
    store = SecretStore(sealed())
    assert job.resolve_everytime_client(store) is None and store.reads == 0


def test_cookie_without_etsid_in_stored_secret_falls_back(monkeypatch):
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    monkeypatch.delenv(et.COOKIE_ENV, raising=False)
    assert job.resolve_everytime_client(SecretStore(sealed("x-et-device=only"))) is None


def test_row_is_read_only_when_collection_is_due(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    store = SecretStore(sealed())
    store.state["everytime-club"] = NOW    # 방금 모았으면 읽지 않는다
    job.run_club_collection(SETTINGS, store, NOW)
    assert store.reads == 0


def test_backoff_blocks_and_cleared_backoff_resumes(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)
    store, client = ClubStore(), FakeClient({"418760": xml(), "375129": xml()})
    store.state["everytime-club-backoff"] = NOW
    job.run_club_collection(SETTINGS, store, NOW, everytime_client=client)
    assert client.calls == []                      # 6시간 쉬는 중
    del store.state["everytime-club-backoff"]      # 관리자 화면이 세션을 저장하면서 지운 것과 같은 상태
    job.run_club_collection(SETTINGS, store, NOW, everytime_client=client)
    assert [c[0] for c in client.calls] == ["list", "list"]


def test_failure_kind_is_recorded_for_admin_status(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)

    class Dead(FakeClient):
        def board(self, board_id):
            raise et.EverytimeSessionError("x")

    class Broken(FakeClient):
        def board(self, board_id):
            raise et.EverytimeError("x")
    store = ClubStore()
    job.run_club_collection(SETTINGS, store, NOW, everytime_client=Dead({}))
    assert store.failures == ["session"] and "everytime-club-backoff" in store.state
    store2 = ClubStore()
    job.run_club_collection(SETTINGS, store2, NOW, everytime_client=Broken({}))
    assert store2.failures == ["error"] and "everytime-club-backoff" not in store2.state


def test_store_ops_secret_and_failure_requests_over_mock_http():
    import json

    import httpx
    store = job.NoticeStore("https://example.supabase.co", "sb_secret_test")
    calls = []

    def handler(request):
        calls.append(request)
        if request.method == "GET":
            return httpx.Response(200, json=[{"ciphertext": "CT"}] if "everytime" in str(request.url) else [])
        return httpx.Response(201)
    store.client._transport = httpx.MockTransport(handler)
    try:
        assert store.ops_secret("everytime") == "CT"
        assert store.ops_secret("none") is None
        store.set_club_failure("session", "2026-12-22T12:00:00+09:00")
    finally:
        store.close()
    get, _, post = calls
    assert get.url.path.endswith("/ops_secrets") and get.url.params["name"] == "eq.everytime"
    assert get.url.params["select"] == "ciphertext"
    assert post.url.path.endswith("/club_collection_state") and post.url.params["on_conflict"] == "key"
    assert json.loads(post.content) == [{"key": "everytime-club-failure", "last_success_at": "2026-12-22T12:00:00+09:00", "detail": "session"}]
    assert "merge-duplicates" in post.headers["prefer"]
