# ruff: noqa: E501
import re
from pathlib import Path

import pytest

from skku_notice import clubs
from skku_notice.parse import ParseError

FIX = Path(__file__).parent / "fixtures" / "clubs"
PAGES = {
    "central-humanities": ({"layout": "central", "campus": "인사", "url": "https://www.skku.edu/skku/campus/activities/stuOrgan01.do"}, 64),
    "central-natural": ({"layout": "central", "campus": "자과", "url": "https://www.skku.edu/skku/campus/activities/stuOrgan02.do"}, 52),
    "cscience": ({"layout": "department", "org": "자연과학대학", "url": "https://cscience.skku.edu/cscience/club.do"}, 10),
    "design": ({"layout": "department", "org": "디자인학과", "url": "https://design.skku.edu/design/club.do"}, 4),
    "ice": ({"layout": "department", "org": "정보통신대학", "url": "https://ice.skku.edu/ice/club.do"}, 11),
    "mech": ({"layout": "department", "org": "기계공학부", "url": "https://mech.skku.edu/me/club.do"}, 6),
    "philosophy": ({"layout": "department", "org": "철학과", "url": "https://skb.skku.edu/philosophy/club.do"}, 3),
    "iesys": ({"layout": "department", "org": "시스템경영공학과", "url": "https://sme.skku.edu/iesys/club.do"}, 2),
    "sw": ({"layout": "department", "org": "소프트웨어융합대학", "url": "https://sw.skku.edu/sw/club.do"}, 1),
}


def parsed(name):
    source, count = PAGES[name]
    result = clubs.parse_directory((FIX / f"{name}.html").read_text(), source)
    assert len(result) == count
    return result


@pytest.mark.parametrize("name", PAGES)
def test_every_fixture_page_parses(name):
    result = parsed(name)
    assert all(c.name and c.source_url.startswith("https://") for c in result)
    assert all(len(c.summary) <= 200 and len(c.recruit_hint) <= 120 for c in result)
    assert len({(c.name, c.org) for c in result}) == len(result)


def test_central_page_has_campus_links_and_summary():
    first = parsed("central-humanities")[0]
    assert (first.name, first.kind, first.campus, first.org) == ("패거리", "central", "인사", None)
    assert first.summary.startswith("패거리는 교내 유일 중앙패션문화동아리입니다")
    assert first.links == ({"type": "instagram", "url": "https://www.instagram.com/skku_fashiongang"},)
    assert parsed("central-natural")[0].campus == "자과"


def test_department_pages_org_categories_and_link_types():
    by = {c.name: c for c in parsed("cscience")}
    assert by["Araxas"].org == "화학과" and by["Araxas"].kind == "college"
    assert "3월달, 9월달" in by["Araxas"].recruit_hint
    scope = {c.name: c for c in parsed("mech")}["SCOPE"]
    assert scope.links == ({"type": "cafe", "url": "https://cafe.naver.com/skkuscope"},)
    ice = {c.name: c for c in parsed("ice")}
    assert [link["type"] for link in ice["아망"].links] == ["other", "instagram"]  # http 홈페이지는 버린다
    assert "(" not in ice["아망"].name
    assert "다빈치" in {c.name for c in parsed("design")}  # 이름 뒤 분류 괄호는 뗀다


def test_recruit_hint_keeps_only_timing_sentences():
    by = {c.name: c for c in parsed("iesys")}
    assert "상시 모집" in by["공차"].recruit_hint
    assert "2월, 8월" in by["시스템경영공학회"].recruit_hint
    assert "활동 요일" not in by["공차"].recruit_hint


def test_empty_pages_are_errors_not_silent_wipes():
    with pytest.raises(ParseError):
        clubs.parse_central("<html></html>", "https://x", "인사")
    with pytest.raises(ParseError):
        clubs.parse_department("<html></html>", "https://x", "철학과")
    with pytest.raises(ParseError):
        clubs.parse_directory("", {"layout": "nope", "url": "https://x"})


# 모든 이름·번호·주소는 꾸며 낸 값이다.
@pytest.mark.parametrize("raw,gone", [
    ("회장 홍길동: user@example.com 으로 연락", ["홍길동", "user@example.com"]),
    ("문의 010-0000-1111 으로", ["010-0000-1111", "1111"]),
    ("연락처 : 010 0000 2222", ["2222"]),
    ("회장-고길동, 부회장-김철수 입니다", ["고길동", "김철수"]),
    ("회장 : 박영희 (010-0000-3333)", ["박영희", "3333"]),
    ("전시회를 다니는 소모임 (대표 - 21시각 이순신)", ["이순신", "대표"]),
    ("지도교수-강감찬 교수님(기계공학부)", ["강감찬"]),
    ("유관순 교수님의 도움으로 설립", ["유관순"]),
    ("인스타그램 @skku_person 로 DM", ["skku_person"]),
    ("대표 신사임당입니다.", ["신사임당"]),
    ("연락처 02-000-4444", ["4444"]),
])
def test_personal_info_is_stripped(raw, gone):
    out = clubs.strip_personal(raw)
    for piece in gone:
        assert piece not in out, (raw, out)


def test_strip_keeps_ordinary_words():
    assert "교수님" in clubs.strip_personal("유관순 교수님의 도움")
    assert clubs.strip_personal("회장 선출 안내") == "회장 선출 안내"
    assert "철학과 교수님" in clubs.strip_personal("철학과 교수님과 학과 교수님")
    assert clubs.strip_personal("대표적인 활동은 봉사입니다") == "대표적인 활동은 봉사입니다"


def test_no_personal_data_survives_in_any_parsed_club():
    for name in PAGES:
        for club in parsed(name):
            text = club.summary + club.recruit_hint + club.name
            assert "@" not in text and not re.search(r"01[0-9][- ]?\d{3,4}[- ]?\d{4}", text), (name, club.name)


def test_fixtures_contain_only_placeholder_personal_data():
    for path in FIX.glob("*.html"):
        text = path.read_text()
        real = [p for p in re.findall(r"01[0-9][- ]?\d{3,4}[- ]?\d{4}", text) if p != "010-0000-0000"]
        assert not real, path.name
        assert set(re.findall(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", text)) <= {"user@example.com"}, path.name


def test_link_classification():
    assert clubs.classify_link("http://cafe.naver.com/x") == {"type": "cafe", "url": "https://cafe.naver.com/x"}
    assert clubs.classify_link("http://fireballs.dothome.co.kr/g5/") is None
    assert clubs.classify_link("javascript:alert(1)") is None
    assert clubs.classify_link("mailto:a@b.c") is None
    assert clubs.classify_link("https://open.kakao.com/o/abc")["type"] == "kakao"
    assert clubs.classify_link("https://club.example.ac.kr/")["type"] == "homepage"
    assert clubs.classify_link("https://u:p@www.instagram.com/x") is None


def test_department_clubs_that_say_hakhoe_are_academic_central_stays_central():
    iesys = {c.name: c.kind for c in parsed("iesys")}
    assert iesys["시스템경영공학회"] == "academic" and iesys["공차"] == "college"
    sw = parsed("sw")[0]
    assert sw.kind == "academic"                       # 이름에 학회
    assert {c.kind for c in parsed("central-humanities")} == {"central"}
    assert {c.kind for c in parsed("central-natural")} == {"central"}


def test_religion_clubs_are_flagged_not_dropped():
    flagged = [c for c in parsed("central-humanities") + parsed("central-natural") if c.flagged]
    assert flagged and all(c.flagged in ("religion", "politics") for c in flagged)
    assert len(parsed("central-humanities")) == 64   # 표시만 하고 버리지 않는다
    assert all("flagged" in c.row() for c in flagged)
