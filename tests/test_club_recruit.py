# ruff: noqa: E501
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from skku_notice import club_recruit as cr
from skku_notice import scheduled_collection as job

KST = ZoneInfo("Asia/Seoul")
NOW = datetime(2026, 12, 22, 12, tzinfo=KST)

INCLUDE = [
    "[인턴연계형 동아리] 1기 3명 중 1명 인턴 전환, 헬로마이미 2기 모집(~12/22)",
    "2027학년도 1학기 중앙동아리 신입 부원 모집 안내",
    "[소모임] 보드게임 소모임 부원 모집",
    "코딩 학회 신입 회원 모집 (상시)",
    "알고리즘 학회 5기 모집",
    "성균 크루 신입 부원 리크루팅",
    "축구 동아리 신입생 모집 ~3/10",
]
EXCLUDE = [
    "2027학년도 함경북도장학회 장학생 모집 안내",
    "[한국인사행정학회] 2026 동계 학술대회 발표논문 모집",
    "2027. 천천청소년청년센터 자치기구 및 동아리 모집 안내",  # 기관이 단체를 모으는 글이라 제외(모듈 설명 참고)
    "2027학년도 1학기 교내장학생 모집",
    "동아리 지원사업 공모 안내",
    "동아리방 배정 신청 안내",            # 모집 말 없음
    "신입생 오리엔테이션 안내",
    "인턴 모집 공고",
    "스터디 룸 예약 안내",
    "학회 참석 지원 신청 안내",            # 학회=학술대회 참석, 회원 말 없음
]


@pytest.mark.parametrize("title", INCLUDE)
def test_included_titles(title):
    assert cr.is_club_recruitment(title), title


@pytest.mark.parametrize("title", EXCLUDE)
def test_excluded_titles(title):
    assert not cr.is_club_recruitment(title), title


def test_body_head_can_supply_the_club_word_but_not_override_exclusion():
    assert cr.is_club_recruitment("2027 신입 부원 모집 안내", "우리 동아리는 ...")
    assert not cr.is_club_recruitment("신입 모집 안내", "학술대회 발표 논문 접수")
    assert not cr.is_club_recruitment("모집 안내", "일반 안내문입니다")


def test_deadline_and_always_open():
    found = cr.classify_school_notice("[동아리] 신입 부원 모집 ~12/30", date(2026, 12, 20))
    assert found.ends_at == datetime(2026, 12, 30, 23, 59, tzinfo=KST) and not found.always_open
    found = cr.classify_school_notice("동아리 신입 부원 상시 모집", date(2026, 12, 20))
    assert found.always_open and found.ends_at is None
    found = cr.classify_school_notice("동아리 신입 부원 모집", "2026-12-20", "모집은 충원 시까지 진행합니다")
    assert found.always_open


CLUBS = [{"id": 1, "name": "패거리", "kind": "central"}, {"id": 2, "name": "SW", "kind": "college"},
         {"id": 3, "name": "코딩 학회", "kind": "academic"}, {"id": 4, "name": "코딩학회 플러스", "kind": "academic"},
         {"id": 5, "name": "성균 농구회", "kind": "central"}, {"id": 6, "name": "성균농구회", "kind": "central"},
         {"id": 7, "name": "한마음 선교회", "kind": "central", "flagged": "religion"}]


def test_club_name_matching():
    assert cr.match_club("패거리 신입 부원 모집", CLUBS) == 1
    assert cr.match_club("SW 동아리 모집", CLUBS) is None            # 짧은 이름은 건너뛴다
    assert cr.match_club("코딩학회 플러스 모집", CLUBS) == 4        # 가장 긴 이름
    assert cr.match_club("성균 농구회 모집", CLUBS) is None          # 같은 길이 둘 → 모호
    assert cr.match_club("아무 글", CLUBS) is None


def test_school_rows_only_for_matching_https_notices():
    notices = [
        {"id": "a/1", "title": "패거리 동아리 신입 부원 모집 ~1/5", "posted_on": "2026-12-20", "url": "https://s/1", "body": None},
        {"id": "a/2", "title": "장학생 모집", "posted_on": "2026-12-20", "url": "https://s/2"},
        {"id": "a/3", "title": "동아리 부원 모집", "posted_on": "2026-12-20", "url": "http://s/3"},
    ]
    rows = cr.school_rows(notices, CLUBS)
    assert len(rows) == 1
    row = rows[0]
    assert row["club_id"] == 1 and row["origin"] == "school_notice" and row["notice_id"] == "a/1"
    assert row["category"] == "central" and row["flagged"] is None
    assert row["apply_url"] == "https://s/1" and row["deadline"].startswith("2027-01-05")
    assert "title" not in row and "body" not in row     # 학교 공지는 복사하지 않고 정보만 덧붙인다


# ── 분류(category): 종류마다 예시 둘 이상 ──
@pytest.mark.parametrize("text,expected", [
    ("연합동아리 신입 부원 모집", "federation"),
    ("타대생도 지원 가능한 동아리 모집", "federation"),
    ("여러 대학이 함께하는 스터디 부원 모집", "federation"),
    ("2027 중앙동아리 신입 부원 모집", "central"),
    ("중앙 동아리 박람회 후 리크루팅", "central"),
    ("컴퓨터공학과 동아리 신입 부원 모집", "college"),
    ("자연과학대학 소모임 부원 모집", "college"),
    ("알고리즘 학회 신입 회원 모집", "academic"),
    ("데이터사이언스 학회 5기 모집", "academic"),
    ("한국인사행정학회 학술대회 논문 모집", "unknown"),    # 외부 학회·학술행사
    ("대한건축학회 신입 회원 모집", "unknown"),
    ("신입 부원 모집", "unknown"),
    ("부원 모집", "unknown"),
])
def test_category_from_text_cues(text, expected):
    assert cr.classify_category(text) == expected


def test_matched_club_kind_wins_over_text_cues():
    assert cr.classify_category("연합동아리처럼 보이는 글", "central") == "central"
    assert cr.classify_category("중앙동아리 글", "academic") == "academic"
    assert cr.classify_category("글", "federation") == "federation"
    assert cr.classify_category("글", "college") == "college"
    assert cr.classify_category("글", "unknown") == "unknown"


def test_linkareer_union_tag_means_federation():
    assert cr.classify_category("수도권 일본어 모임", None, ("연합", "어학")) == "federation"
    assert cr.classify_category("수도권 일본어 모임", None, ("어학",)) == "unknown"


# ── 종교·정치 걸러내기(데이터는 남기고 flagged만) ──
@pytest.mark.parametrize("text,expected", [
    ("기독교 동아리 신입 모집", "religion"),
    ("성경 공부 모임 부원 모집", "religion"),
    ("CCC 신입 회원 모집", "religion"),
    ("IVF 동아리 모집", "religion"),
    ("네비게이토 선교 모임", "religion"),
    ("청년당 당원 모집", "politics"),
    ("정치 캠프 자원봉사 동아리", "politics"),
    ("정당 청년위원회 모집", "politics"),
    ("정당한 사유 없는 불참 안내", None),         # 오탐 막기
    ("예수금 투자 스터디 부원 모집", None),
    ("CCCP 포스터 동아리", None),
    ("보드게임 동아리 부원 모집", None),
    ("밴드 동아리 신입 부원 모집", None),
])
def test_religion_politics_screening(text, expected):
    assert cr.screen_flag(text) == expected


def test_flagged_rows_are_kept_but_hidden_from_defaults():
    notices = [{"id": "a/1", "title": "기독교 동아리 신입 부원 모집", "posted_on": "2026-12-20", "url": "https://s/1"},
               {"id": "a/2", "title": "연합 동아리 신입 부원 모집", "posted_on": "2026-12-20", "url": "https://s/2"},
               {"id": "a/3", "title": "한마음 선교회 부원 모집", "posted_on": "2026-12-20", "url": "https://s/3"},
               {"id": "a/4", "title": "밴드 동아리 부원 모집", "posted_on": "2026-12-20", "url": "https://s/4"}]
    rows = {r["notice_id"]: r for r in cr.school_rows(notices, CLUBS)}
    assert len(rows) == 4                                  # 하나도 버리지 않는다
    assert rows["a/1"]["flagged"] == "religion" and not cr.default_visible(rows["a/1"])
    assert rows["a/2"]["category"] == "federation" and rows["a/2"]["flagged"] is None
    assert not cr.default_visible(rows["a/2"])
    assert rows["a/3"]["flagged"] == "religion"            # 연결된 동아리의 표시를 이어받는다(이름에도 '선교')
    assert cr.default_visible(rows["a/4"]) and rows["a/4"]["category"] == "unknown"


def _lk(nodes):
    def post(url, body, headers):
        assert url == "https://api.linkareer.com/graphql" and headers["Origin"] == "https://linkareer.com"
        assert body["variables"]["f"] == {"activityTypeID": "2", "status": "OPEN"}
        assert body["variables"]["p"]["page"] == 1
        post.calls += 1
        return {"data": {"activities": {"nodes": nodes}}}
    post.calls = 0
    return post


def test_linkareer_clubs_only_club_type_and_open():
    def ms(d):
        return int(d.timestamp() * 1000)
    nodes = [
        {"id": "1", "title": "데이터분석 연합 학술동아리 INSIGHT 신입 부원 모집", "organizationName": "INSIGHT",
         "recruitStartAt": ms(datetime(2026, 12, 15, tzinfo=KST)), "recruitCloseAt": ms(datetime(2026, 12, 31, 23, 59, tzinfo=KST)),
         "activityTypeID": 2, "categories": [{"name": "연합"}]},
        {"id": "2", "title": "공모전 동아리", "activityTypeID": 3},                       # 다른 분류
        {"id": "3", "title": "3주 완성 스피치 레슨", "activityTypeID": 2},                # 동아리 말 없음
        {"id": "4", "title": "지난 동아리 모집", "recruitCloseAt": ms(datetime(2026, 12, 1, tzinfo=KST)), "activityTypeID": 2},
        {"id": "x/../5", "title": "이상한 번호 동아리", "activityTypeID": 2},
        {"id": "6", "title": "상시 모집 소모임", "activityTypeID": 2, "categories": [{"name": "문화생활"}]},
    ]
    post = _lk(nodes)
    rows = cr.linkareer_clubs(post, NOW, [])
    assert post.calls == 1
    assert [r["url"] for r in rows] == ["https://linkareer.com/activity/1", "https://linkareer.com/activity/6"]
    first = rows[0]
    assert first["origin"] == "linkareer" and first["origin_post_id"] == first["article_no"] == "1"
    assert first["starts_on"] == "2026-12-15" and first["deadline"].startswith("2026-12-31")
    assert first["category"] == "federation" and rows[1]["category"] == "federation"   # 링커리어 기본은 외부 연합
    assert first["body"] == "모집 기간 12.15~12.31 · 링커리어에서 지원"       # 원문 대신 추출한 항목 한 줄
    assert rows[1]["always_open"] and rows[1]["starts_on"] == "2026-12-22" and rows[1]["body"].startswith("상시 모집")


def test_linkareer_row_says_skku_only_becomes_campus_and_never_keeps_original_text():
    node = {"id": "9", "title": "성균관대 재학생 전용 보드게임 동아리 부원 모집", "activityTypeID": 2,
            "detailText": {"text": "원문 본문과 010-0000-0000"}, "categories": [{"name": "문화생활"}]}
    (row,) = cr.linkareer_clubs(_lk([node]), NOW, [])
    assert row["category"] == "unknown"                  # 교내(club-campus)로 간다
    assert "원문" not in str(row) and "010" not in str(row)
    assert set(row) >= {"origin", "origin_post_id", "article_no", "title", "url", "deadline", "body", "category", "flagged"}


def test_linkareer_api_error_raises():
    with pytest.raises(ValueError):
        cr.linkareer_clubs(lambda *_: {"errors": [{}]}, NOW, [])


class ClubStore:
    restricted = False

    def __init__(self, state=None, missing=False):
        self.state = dict(state or {})
        self.synced, self.recruitments, self.missing = [], [], missing

    def club_state(self, key):
        if self.missing:
            raise job.StoreError("x", missing_function=True)
        return self.state.get(key)

    def set_club_state(self, key, stamp):
        self.state[key] = datetime.fromisoformat(stamp)

    def club_names(self):
        return [{"id": 9, "name": "패거리", "org": None, "kind": "central"}]

    def club_sync_directory(self, url, rows):
        self.synced.append((url, len(rows)))
        return len(rows)

    def club_upsert_posts(self, rows):
        self.recruitments.append(rows)
        return len(rows)

    def touch_club_sources(self, stamp):
        self.touched = stamp


def _settings(directory=None, linkareer=True):
    return {"user_agent": "t", "timeout_seconds": 1, "request_gap_seconds": 0,
            "clubs": {"directory": directory or [], **({"linkareer": {"url": "https://linkareer.com/list/club"}} if linkareer else {})}}


def test_run_club_collection_weekly_directory_hourly_linkareer_and_new_notices(monkeypatch):
    monkeypatch.setattr(job.time, "sleep", lambda _s: None)
    html = (Path(__file__).parent / "fixtures" / "clubs" / "iesys.html").read_text()
    page = {"id": "iesys-club", "layout": "department", "org": "시스템경영공학과", "url": "https://sme.skku.edu/iesys/club.do"}
    store, fetched = ClubStore(), []
    post = _lk([{"id": "7", "title": "연합 동아리 부원 모집", "activityTypeID": 2}])
    new = [{"id": "a/1", "title": "패거리 동아리 부원 모집", "posted_on": "2026-12-22", "url": "https://s/1"}]
    failed = job.run_club_collection(_settings([page]), store, NOW, new,
                                     fetch=lambda url: fetched.append(url) or html, post=post)
    assert failed == 0 and fetched == [page["url"]] and store.synced == [(page["url"], 2)]
    assert len(store.recruitments) == 1  # 묶음 한 번
    assert {r["origin"] for r in store.recruitments[0]} == {"school_notice", "linkareer"}
    assert [r["club_id"] for r in store.recruitments[0] if r["origin"] == "school_notice"] == [9]
    assert store.touched
    assert set(store.state) == {"directory:iesys-club", "linkareer-club"}
    # 바로 다시 실행하면 목록 쪽도 링커리어도 다시 요청하지 않는다.
    fetched.clear()
    post2 = _lk([])
    job.run_club_collection(_settings([page]), store, NOW, [], fetch=lambda url: fetched.append(url) or html, post=post2)
    assert fetched == [] and post2.calls == 0
    assert store.recruitments[-1] == []


def test_run_club_collection_failures_are_counted_not_raised_and_keep_state(monkeypatch):
    monkeypatch.setattr(job.time, "sleep", lambda _s: None)
    page = {"id": "iesys-club", "layout": "department", "org": "x", "url": "https://sme.skku.edu/iesys/club.do"}
    store = ClubStore()
    failures = {}

    def bad_post(*_):
        raise job.FetchError("boom")

    failed = job.run_club_collection(_settings([page]), store, NOW, [], fetch=lambda url: "<html></html>",
                                     post=bad_post, failures=failures)
    assert failed == 2 and store.synced == [] and store.state == {}
    assert set(failures) == {"directory:iesys-club", "linkareer-club"}


def test_run_club_collection_skips_quietly_before_migration():
    store = ClubStore(missing=True)
    page = {"id": "p", "layout": "central", "campus": "인사", "url": "https://x"}
    assert job.run_club_collection(_settings([page]), store, NOW, [], fetch=lambda u: "", post=_lk([])) == 0
    assert store.recruitments == []


def test_run_collection_reports_only_newly_saved_notices(monkeypatch):
    from skku_notice.model import Notice
    from tests.test_scheduled_collection import MemoryStore
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    notice = Notice("school", "1", "동아리 부원 모집", "학사", "https://www.skku.edu/n?articleNo=1", date(2026, 12, 22), False)
    monkeypatch.setattr(job, "fetch_list", lambda *_: "x")
    monkeypatch.setattr(job, "parse_list", lambda *_: [notice])
    monkeypatch.setattr(job, "fetch_detail", lambda *_: "d")
    monkeypatch.setattr(job, "parse_detail", lambda *_: SimpleNamespace(
        body_text="b", body_html="<p>b</p>", attachments=(), images=()))
    settings = {"sources": [{"id": "school", "name": "학교", "kind": "skku-cms", "url": "https://www.skku.edu/notice"}],
                "user_agent": "t", "timeout_seconds": 2}
    store, new = MemoryStore(), []
    job.run_collection(settings, store, NOW, new_notices=new)
    assert [r["id"] for r in new] == ["school/1"]
    again = []
    job.run_collection(settings, store, NOW, new_notices=again)
    assert again == []


def test_saved_club_notice_with_a_deadline_becomes_a_calendar_event():
    """동아리 글도 platform_notices의 deadline·category를 쓰므로 저장하면 구글 캘린더 일정이 된다."""
    from skku_notice import gcal_worker
    from tests.test_gcal_worker import NOW as GNOW
    from tests.test_gcal_worker import Store, notice
    club = notice(372855, deadline="2026-11-20T14:59:00+00:00", title="[INSIGHT] 연합 학술동아리 신입 부원 모집", source="club-federation")
    club["category"] = "연합 동아리"
    desired = gcal_worker.build_desired(Store([club]), "user-a", GNOW)
    assert [e["extendedProperties"]["private"]["skkuNotice"] for e in desired.values()] == ["club-federation/372855"]
