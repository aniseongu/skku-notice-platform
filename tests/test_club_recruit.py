# ruff: noqa: E501
from datetime import datetime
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

    failures: list = []

    def set_club_failure(self, kind, stamp):
        self.failures = [*self.failures, kind]

    def club_names(self):
        return [{"id": 9, "name": "패거리", "org": None, "kind": "central"}]

    def club_sync_directory(self, url, rows):
        self.synced.append((url, len(rows)))
        return len(rows)

    def club_upsert_posts(self, rows):
        self.recruitments.append(rows)
        return len(rows)

    def club_sweep(self):
        return {}

    def touch_club_sources(self, stamp):
        self.touched = stamp


def _settings(directory=None, linkareer=True):
    return {"user_agent": "t", "timeout_seconds": 1, "request_gap_seconds": 0,
            "clubs": {"directory": directory or [], **({"linkareer": {"url": "https://linkareer.com/list/club"}} if linkareer else {})}}


def test_saved_club_notice_with_a_deadline_becomes_a_calendar_event():
    """동아리 글도 platform_notices의 deadline·category를 쓰므로 저장하면 구글 캘린더 일정이 된다."""
    from skku_notice import gcal_worker
    from tests.test_gcal_worker import NOW as GNOW
    from tests.test_gcal_worker import Store, notice
    club = notice(372855, deadline="2026-11-20T14:59:00+00:00", title="[INSIGHT] 연합 학술동아리 신입 부원 모집", source="club-federation")
    club["category"] = "연합 동아리"
    desired = gcal_worker.build_desired(Store([club]), "user-a", GNOW)
    assert [e["extendedProperties"]["private"]["skkuNotice"] for e in desired.values()] == ["club-federation/372855"]


@pytest.mark.parametrize("text", ["열전도 연구 동아리 부원 모집", "전도성 고분자 학회 신입 모집", "전도율 측정 스터디 부원 모집",
                                  "정당성 논증 학회 신입 회원 모집", "정당화 이론 스터디 회원 모집", "예수금 관리 투자 동아리 부원 모집"])
def test_flag_words_skip_engineering_and_law_phrases(text):
    assert cr.screen_flag(text) is None


@pytest.mark.parametrize("text,expected", [("캠퍼스 전도 모임 부원 모집", "religion"), ("노방 전도 동아리 신입 모집", "religion"),
                                           ("정당 청년 모임 부원 모집", "politics"), ("선교 동아리 부원 모집", "religion")])
def test_flag_words_still_catch_real_cases(text, expected):
    assert cr.screen_flag(text) == expected
