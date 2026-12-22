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


# ── 쿠키 교체(Set-Cookie)·브라우저 UA·되저장 ──
import io  # noqa: E402
import json  # noqa: E402
import urllib.response  # noqa: E402
from email.message import Message  # noqa: E402
from urllib.request import HTTPSHandler  # noqa: E402

UA = "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 TestBrowser"


class FakeHttps(HTTPSHandler):
    """api.everytime.kr 대신 응답하고, 받은 요청 머리글을 기록한다. set_cookie가 있으면 Set-Cookie로 돌려준다."""

    def __init__(self, body=None, set_cookie=()):
        super().__init__()
        self.body, self.set_cookie, self.seen = body or xml(art(1, "[패거리] 모집 ~12/30")), list(set_cookie), []

    def https_open(self, req):
        self.seen.append(dict(req.header_items()))
        headers = Message()
        for line in self.set_cookie:
            headers["Set-Cookie"] = line
        response = urllib.response.addinfourl(io.BytesIO(self.body), headers, req.full_url, 200)
        response.msg = "OK"
        return response


def make_client(payload, handler):
    return et.client_from_secret(payload, (handler,))


def test_session_payload_ua_is_sent_with_language_and_cookie_header():
    handler = FakeHttps()
    client = make_client(et.session_payload("SID1", "DEV1", UA), handler)
    client.board("418760")
    sent = {k.lower(): v for k, v in handler.seen[0].items()}
    assert sent["user-agent"] == UA and sent["accept-language"] == "ko-KR,ko;q=0.9"
    assert sent["origin"] == "https://everytime.kr" and sent["referer"] == "https://everytime.kr/418760"
    assert set(sent["cookie"].split("; ")) == {"etsid=SID1", "x-et-device=DEV1"}


def test_legacy_cookie_header_payload_still_works_with_default_ua():
    handler = FakeHttps()
    client = make_client("etsid=OLD; x-et-device=OLDDEV", handler)
    client.board("418760")
    sent = {k.lower(): v for k, v in handler.seen[0].items()}
    assert sent["user-agent"] == et.USER_AGENT and "etsid=OLD" in sent["cookie"]
    assert client.rotated_payload() is None
    assert et.client_from_secret('{"nope":1}') is None and et.client_from_secret("{broken") is None


def test_rotated_etsid_is_followed_and_reported_only_when_changed():
    handler = FakeHttps(set_cookie=["etsid=NEWSID; Domain=.everytime.kr; Path=/; Secure; HttpOnly"])
    client = make_client(et.session_payload("SID1", "DEV1", UA), handler)
    assert client.rotated_payload() is None            # 요청 전: 바뀐 것 없음
    client.board("418760")
    payload = json.loads(client.rotated_payload())
    assert payload["etsid"] == "NEWSID" and payload["x_et_device"] == "DEV1" and payload["ua"] == UA
    client.board("375129")                              # 두 번째 요청은 새 값을 보낸다
    assert "etsid=NEWSID" in {k.lower(): v for k, v in handler.seen[1].items()}["cookie"]


def test_unchanged_values_and_small_expiry_moves_do_not_trigger_write_back():
    same = FakeHttps(set_cookie=["etsid=SID1; Domain=.everytime.kr; Path=/"])
    client = make_client(et.session_payload("SID1", "DEV1", UA), same)
    client.board("418760")
    assert client.rotated_payload() is None
    import time as _time
    far = int(_time.time()) + 30 * 86400
    again = FakeHttps(set_cookie=[f"etsid=SID1; Domain=.everytime.kr; Path=/; Max-Age={30 * 86400}"])
    client2 = make_client(et.session_payload("SID1", "DEV1", UA, {"etsid": far - 3600}), again)
    client2.board("418760")                             # 만료가 1시간 늦춰졌을 뿐이면 저장하지 않는다
    assert client2.rotated_payload() is None


def test_later_expiry_of_legacy_payload_is_saved_once():
    handler = FakeHttps(set_cookie=[f"etsid=SID1; Domain=.everytime.kr; Path=/; Max-Age={30 * 86400}"])
    client = make_client("etsid=SID1; x-et-device=DEV1", handler)
    client.board("418760")
    data = json.loads(client.rotated_payload())
    assert data["etsid"] == "SID1" and data["exp"]["etsid"] > 0


def test_persist_rotation_encrypts_swaps_only_when_changed_and_never_logs(monkeypatch, capsys):
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    swaps = []

    class Swap(SecretStore):
        def swap_ops_secret(self, name, old, new):
            swaps.append((name, old, new))
            return True
    handler = FakeHttps(set_cookie=["etsid=NEWSID; Domain=.everytime.kr; Path=/"])
    stored = et.encrypt_session(SESSION_KEY, et.session_payload("SID1", "DEV1", UA))
    client = make_client(et.session_payload("SID1", "DEV1", UA), handler)
    client.stored_ciphertext = stored
    store = Swap(stored)
    job.persist_everytime_rotation(store, client)
    assert swaps == []                                   # 요청 전에는 바뀐 게 없다
    client.board("418760")
    job.persist_everytime_rotation(store, client)
    (name, old, new), = swaps
    assert name == "everytime" and old == stored and "NEWSID" not in new
    assert json.loads(et.decrypt_session(SESSION_KEY, new))["etsid"] == "NEWSID"
    out = capsys.readouterr().out
    assert "NEWSID" not in out and "SID1" not in out and UA not in out


def test_persist_rotation_failure_is_quiet_and_needs_session_key(monkeypatch, capsys):
    handler = FakeHttps(set_cookie=["etsid=NEWSID; Domain=.everytime.kr; Path=/"])
    client = make_client(et.session_payload("SID1", None, None), handler)
    client.board("418760")

    class Boom(SecretStore):
        def swap_ops_secret(self, name, old, new):
            raise job.StoreError("x")
    monkeypatch.delenv(et.SESSION_KEY_ENV, raising=False)
    store = Boom()
    job.persist_everytime_rotation(store, client)       # 키가 없으면 아무것도 하지 않는다
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    job.persist_everytime_rotation(store, client)       # 저장 실패는 조용히 넘어간다
    out = capsys.readouterr().out
    assert "저장 실패" in out and "NEWSID" not in out


def test_resolve_client_reads_json_payload_ua_and_keeps_ciphertext(monkeypatch):
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    stored = et.encrypt_session(SESSION_KEY, et.session_payload("SID9", "DEV9", UA))
    client = job.resolve_everytime_client(SecretStore(stored))
    assert client.user_agent == UA and client.stored_ciphertext == stored


def test_store_swap_ops_secret_is_compare_and_swap_over_mock_http():
    import httpx
    store = job.NoticeStore("https://example.supabase.co", "sb_secret_test")
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json=[{"name": "everytime"}] if request.method == "PATCH" else [])
    store.client._transport = httpx.MockTransport(handler)
    try:
        assert store.swap_ops_secret("everytime", "OLD", "NEW") is True
        assert store.swap_ops_secret("everytime", None, "NEW") is True
    finally:
        store.close()
    patch, post = calls
    assert "rotated_at" in json.loads(patch.content) and "updated_at" not in json.loads(patch.content)
    assert "updated_at" not in json.loads(post.content)[0]
    assert patch.method == "PATCH" and patch.url.params["ciphertext"] == "eq.OLD" and patch.url.params["name"] == "eq.everytime"
    assert json.loads(patch.content)["ciphertext"] == "NEW"
    assert post.method == "POST" and "ignore-duplicates" in post.headers["prefer"]


def test_hourly_list_request_runs_even_when_nothing_is_new(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)
    from datetime import timedelta
    store = ClubStore()
    client = FakeClient({"418760": xml(), "375129": xml()})
    job.run_club_collection(SETTINGS, store, NOW, everytime_client=client)
    first = len(client.calls)
    job.run_club_collection(SETTINGS, store, NOW + timedelta(minutes=30), everytime_client=client)
    assert len(client.calls) == first                    # 30분 뒤에는 다시 요청하지 않는다
    job.run_club_collection(SETTINGS, store, NOW + timedelta(hours=1), everytime_client=client)
    assert len(client.calls) == first * 2                # 1시간 뒤에는 새 글이 없어도 목록을 다시 불러 활동을 갱신한다


@pytest.mark.parametrize("payload", [
    et.session_payload("SID\r\nX-Evil: 1", "DEV", None), et.session_payload("SID", "a;b", None),
    et.session_payload("SID", "DEV", "UA\r\nX: 1"), et.session_payload("SID", "DEV", "한글UA"),
    et.session_payload("SID", "DEV\x00", None), "etsid=A\r\nB",
])
def test_invalid_stored_values_are_session_errors_without_leaking(payload):
    with pytest.raises(et.EverytimeSessionError) as info:
        et.client_from_secret(payload)
    assert "SID" not in str(info.value) and "Evil" not in str(info.value)


def test_ua_with_semicolons_is_fine_and_header_valueerror_becomes_session_error():
    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0"
    client = et.client_from_secret(et.session_payload("SID", "DEV", ua))
    assert client.user_agent == ua

    class Bad(HTTPSHandler):
        def https_open(self, req):
            raise ValueError("Invalid header value b'SID'")
    client = et.client_from_secret(et.session_payload("SID", "DEV", None), (Bad(),))
    with pytest.raises(et.EverytimeSessionError) as info:
        client.board("418760")
    assert "SID" not in str(info.value)


def test_invalid_stored_session_is_a_normal_failure_record(monkeypatch):
    monkeypatch.setattr(et.time, "sleep", lambda _s: None)
    monkeypatch.setenv(et.SESSION_KEY_ENV, SESSION_KEY)
    store, failures = SecretStore(et.encrypt_session(SESSION_KEY, et.session_payload("SID\nX", "D", None))), {}
    assert job.run_club_collection(SETTINGS, store, NOW, failures=failures) == 1
    assert failures == {"everytime-club": "EverytimeSession"}
    assert store.failures == ["session"] and "everytime-club-backoff" in store.state
