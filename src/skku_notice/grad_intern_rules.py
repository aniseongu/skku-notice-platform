# ruff: noqa: E501
"""소프트웨어학과 졸업평가(인턴십)와 학교 신3품 인턴십 영역 판정 엔진.

외부 API를 쓰지 않는다. Gemini는 공고에서 사실만 뽑고(grad_intern_facts), 규정의 하드 조건은 여기서 결정한다.
공고만 보고 확정할 수 없는 것(기관 평가 60점, 증빙 서류, 위원회 심의, 학교 승인)은 "수행 후 확인"으로 남기고
절대 통과로 표시하지 않는다. 학과(DEPT)와 학교 3품(3P)은 서로 독립이다.
"""

from __future__ import annotations

import calendar
import re
from dataclasses import dataclass, field
from datetime import date, timedelta

from skku_notice.grad_intern_sources import DEPT_RULESET, P3_RULESET, SOURCES

LIKELY = "LIKELY"
CONDITIONAL = "CONDITIONAL"
NEEDS_REVIEW = "NEEDS_REVIEW"
NOT_ELIGIBLE = "NOT_ELIGIBLE"
NOT_APPLICABLE = "NOT_APPLICABLE"

PASS = "pass"
FAIL = "fail"
UNKNOWN = "unknown"

ORG_TYPES = (
    "incorporated_company", "incorporated_institute", "public_agency", "skku_sw_lab",
    "other_university_lab", "other", "unknown",
)
COMPANY_TYPES = ("incorporated_company", "incorporated_institute", "public_agency")
WORK_MODES = ("full_time", "part_time", "unknown")
SW_CATEGORIES = (
    "application_embedded", "cloud_platform", "data_ai", "system_network", "security", "software_qa",
)
# mixed_it: 여러 직무를 모집하고 그중 디지털·IT 구분이 있는 공고(몇 개만 해당해도 그 직무로 지원하면 되므로 가능으로 본다)
TASK_CATEGORIES = SW_CATEGORIES + ("non_software", "other", "mixed_it", "unknown")

MIN_FULL_TIME_DAYS = 28  # 제28조 1호: 전일제 4주 이상
MIN_PART_TIME_HOURS = 160  # 제28조 1호: 파트타임 160시간 이상
LAB_MIN_MONTHS = 6  # 제28조 2호
LAB_SEMESTER_MONTHS, LAB_SEMESTER_HOURS = 4, 80
LAB_VACATION_MONTHS, LAB_VACATION_HOURS = 2, 160
P3_MIN_HOURS = 280  # 학교 공지: 비교과 현장실습 280시간
P3_MAX_DAILY_HOURS = 8  # 1일 8시간, 주 5일 이내


@dataclass(frozen=True)
class GradProfile:
    """학번은 입학 연도 네 자리까지만 쓴다. 이름, 학번 전체, 연락처는 다루지 않는다."""

    admission_year: int | None = None
    degree_track: str = "unknown"  # original_major | double_major | other | unknown
    sw_major: bool | None = None
    university_3p_selected: bool | None = None


@dataclass(frozen=True)
class InternFacts:
    """공고에서 뽑은 사실. 값이 없으면 unknown/None이고, 추측으로 채우지 않는다."""

    organization_type: str = "unknown"
    corporate_status_verified: bool = False
    work_mode: str = "unknown"
    start_date: date | None = None
    end_date: date | None = None
    explicitly_stated_hours: int | None = None
    # 공고에 "1일 8시간", "주 5일"처럼 적힌 하루 근무시간과 주당 근무일수(둘 다 있을 때만 총 시간을 계산한다)
    daily_hours: int | None = None
    days_per_week: int | None = None
    task_category: str = "unknown"
    academic_credit: float | None = None
    # 공고에 "5개월"처럼 기간만 적힌 경우의 개월 수(시작·종료일이 없을 때만 쓴다)
    duration_months: int | None = None
    # 개월·주·근무일수로 적힌 기간을 날짜 수로 바꾼 값(시작·종료일이 없을 때만)
    duration_days: int | None = None
    # 교내 연구실: 월별 계획 시간. ("semester"|"vacation", 시간)
    monthly_hours: tuple[tuple[str, int], ...] = ()
    # 공고에서 읽은 직무 이름(여러 직무를 모집하면 여러 개). 판정 근거에 어떤 직무가 관련 있어 보이는지 이름으로 말하는 데 쓴다.
    roles: tuple[str, ...] = ()
    # 직무 이름은 비SW지만 사용자의 LLM 판정 이유에 개발·데이터 분석 같은 SW 업무가 적혀 있다(학과 심의에서 확인해야 한다)
    sw_work_in_judgment: bool = False
    # 공고 원문에서 찾은 SW 업무 구절("클라우드 인프라 운영 및 모니터링"). 통과 문구에 어떤 업무인지 적는다(사용자 지시 2026-11-13).
    sw_task: str | None = None
    # 업무 분야를 공고가 아니라 사용자의 AI 판정 이유로만 정했다(공고에서 그 업무를 못 찾으면 통과로 단정하지 않는다)
    sw_from_judgment: bool = False


@dataclass(frozen=True)
class Check:
    rule_id: str
    result: str  # pass | fail | unknown
    note: str


@dataclass(frozen=True)
class Assessment:
    status: str
    rule_version: str
    label: str
    checks: tuple[Check, ...] = ()
    unknowns: tuple[str, ...] = ()
    after_completion: tuple[str, ...] = ()
    notes: tuple[str, ...] = ()
    sources: tuple[dict, ...] = field(default_factory=tuple)

    def as_dict(self) -> dict:
        return {
            "status": self.status, "rule_version": self.rule_version, "label": self.label,
            "checks": [{"rule_id": c.rule_id, "result": c.result, "note": c.note} for c in self.checks],
            "unknowns": list(self.unknowns), "after_completion": list(self.after_completion),
            "notes": list(self.notes), "sources": list(self.sources),
        }


# --- 날짜 계산 ----------------------------------------------------------------------------------

def inclusive_days(start: date | None, end: date | None) -> int | None:
    if start is None or end is None or end < start:
        return None
    return (end - start).days + 1


def weekdays_between(start: date, end: date) -> int:
    """시작일과 종료일을 포함한 평일 수. 공휴일은 알 수 없어 빼지 않는다(그래서 시간의 상한이다)."""
    count, day = 0, start
    while day <= end:
        count += day.weekday() < 5
        day += timedelta(days=1)
    return count


def _add_months(day: date, months: int) -> date:
    index = day.month - 1 + months
    year, month = day.year + index // 12, index % 12 + 1
    return date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def spans_months(start: date | None, end: date | None, months: int) -> bool | None:
    """시작일부터 달력으로 months개월 이상인지. 날짜를 모르면 None."""
    if start is None or end is None or end < start:
        return None
    return end >= _add_months(start, months) - timedelta(days=1)


def _crosses_year(start: date | None, end: date | None) -> bool:
    return start is not None and end is not None and start.year != end.year


# --- 학과 졸업평가 -------------------------------------------------------------------------------

def _dept_applicability(profile: GradProfile) -> tuple[str, str]:
    """('yes'|'no'|'unknown', 이유). 제3조: 소프트웨어학과 원전공 2017학번 이후만 인턴십이 졸업평가 항목이다."""
    if profile.sw_major is False:
        return "no", "소프트웨어학과 학생이 아니라서 이 졸업요건은 해당 없어요"
    if profile.degree_track == "double_major":
        return "no", "복수전공은 인턴십이 아니라 다른 졸업평가를 받아요"
    if profile.admission_year is not None and profile.admission_year < 2017:
        return "no", "2017학번 이전은 인턴십이 졸업평가 항목이 아니에요"
    if profile.sw_major and profile.degree_track == "original_major" and profile.admission_year is not None:
        return "yes", ""
    return "unknown", "전공과 입학 연도를 알려 주면 졸업요건 해당 여부를 확인해요"


# 직무 이름에 소프트웨어·IT를 뜻하는 말이 있으면 소프트웨어와 관련 있어 보이는 직무로 본다(판정이 아니라 근거에 이름을 적기 위한 분류).
IT_ROLE_NAME = re.compile(
    r"UI\s*/?\s*UX|UX|웹\s*디자인|전산|IT\s*업무|개발|엔지니어|프로그래|소프트웨어|\bSW\b|\bIT\b|디지털|데이터|\bAI\b|인공지능|시스템|인프라|클라우드|보안|네트워크|플랫폼|\bQA\b|테스트"
    r"|engineer|developer|software|back-?end|front-?end|full-?stack|devops|\bdba\b|architect|scientist|programmer|백엔드|프론트|풀스택|웹\s*개발|서버|앱\s*개발",
    re.I)
_ROLE_TAIL = re.compile(r"\s*\(?\s*\d+\s*명\s*\)?|\s*(?:관련|분야|직무|부문|모집)\s*$")


def clean_role(text: str) -> str:
    """공고의 직무 표기("디지털·IT(50명)", "일반사무26명")에서 이름만 남긴다."""
    value = str(text or "").strip()
    for _ in range(3):
        value = _ROLE_TAIL.sub("", value).strip(" ·,/:-(")
    return value[:24]


# "시스템", "플랫폼"처럼 뜻이 넓은 말만 있는 직무는 설비·공정·건설 같은 말과 함께 나오면 IT 직무가 아니다
# ("ASU설비 운영(운전,설비 운영 시스템)"). 개발·전산·IT·데이터처럼 분명한 말이 있으면 그대로 IT 직무로 본다.
STRONG_IT_ROLE = re.compile(
    r"UI\s*/?\s*UX|웹\s*디자인|전산|IT\s*업무|개발|프로그래|소프트웨어|\bSW\b|\bIT\b|데이터|\bAI\b|인공지능|클라우드|정보\s*보안|\bQA\b"
    r"|engineer|developer|software|back-?end|front-?end|full-?stack|devops|\bdba\b|scientist|programmer|백엔드|프론트|풀스택|엔지니어", re.I)
NON_IT_ROLE = re.compile(r"설비|공정|플랜트|건설|시공|전기|기계|생산|물류|운전")


def related_roles(roles: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(role for role in roles
                 if IT_ROLE_NAME.search(role) and (STRONG_IT_ROLE.search(role) or not NON_IT_ROLE.search(role)))


def _role_names(roles: tuple[str, ...]) -> str:
    """직무 이름을 앞의 두 개까지만 적고 나머지는 "외 N개"로 줄인다(모든 직무를 늘어놓지 않는다)."""
    names = ", ".join(f"‘{role}’" for role in roles[:2])
    return f"{names} 외 {len(roles) - 2}개" if len(roles) > 2 else names


def _named(roles: tuple[str, ...], template: str, plain: str) -> str:
    """공고의 직무 이름을 문장에 넣는다(앞의 두 개까지, 문장이 60자를 넘으면 하나만). 이름이 없으면 기본 문구."""
    if not roles:
        return plain
    def fill(names: tuple[str, ...]) -> str:
        last = names[-1][-1:] if names and names[-1] else ""
        # 받침이 있으면 "은", 없으면 "는"(한글이 아니면 "는")
        topic = "은" if "가" <= last <= "힣" and (ord(last) - ord("가")) % 28 else "는"
        return template.format(names=_role_names(names), topic=topic)

    text = fill(roles[:2])
    if len(text) > 60 and len(roles) > 1:
        text = fill(roles[:1])
    return text


def _work_check(facts: InternFacts) -> Check:
    roles = tuple(dict.fromkeys(role for role in facts.roles if role))
    related = related_roles(roles)
    if facts.task_category in SW_CATEGORIES:
        if related and len(roles) > len(related):
            return Check("DEPT-WORK", PASS, f"여러 직무 중 {_role_names(related)} 직무가 학과가 정한 SW 업무 분야로 보여요(심의는 따로 있어요)")
        if related:
            return Check("DEPT-WORK", PASS, f"{_role_names(related)} 직무가 학과가 정한 SW 업무 분야로 보여요(심의는 따로 있어요)")
        # 공고 원문의 SW 업무 구절이 있으면 그것을 적는다(어떤 업무가 SW인지 보이게).
        if facts.sw_task:
            return Check("DEPT-WORK", PASS, f"‘{facts.sw_task}’ 업무가 학과가 정한 SW 업무 분야로 보여요(심의는 따로 있어요)")
        # 판정 이유로만 SW라고 본 공고인데 공고에서 그 업무를 찾지 못했다: 통과로 단정하지 않는다.
        if facts.sw_from_judgment:
            return Check("DEPT-WORK", UNKNOWN, "AI는 SW 업무로 봤지만 공고에서 그 업무를 찾지 못했어요")
        # SW 관련 공고는 어떤 직무가 관련 있는지 이름을 적는다(사용자 지시 2026-11-13). 이름을 모를 때만 일반 문구.
        return Check("DEPT-WORK", PASS, _named(roles, "{names} 직무가 학과가 정한 SW 업무 분야로 보여요(심의는 따로 있어요)",
                                              "공고의 담당 업무가 학과가 정한 SW 업무 분야로 보여요(심의는 따로 있어요)"))
    if facts.task_category == "non_software" and facts.sw_work_in_judgment:
        return Check("DEPT-WORK", UNKNOWN, _named(
            roles, "{names}{topic} SW 직무가 아니지만 개발·데이터 업무가 섞여 있어 학과 심의에서 확인해야 해요",
            "직무 이름은 SW가 아니지만 개발·데이터 업무가 섞여 있어 학과 심의에서 확인해야 해요"))
    if facts.task_category == "non_software":
        # 무엇이 SW와 먼지 바로 보이게 직무 이름이 하나로 분명할 때만 적는다(여러 개면 늘어놓지 않고 일반 문구)
        if len(roles) == 1:
            return Check("DEPT-WORK", FAIL, f"‘{roles[0]}’ 업무는 IT·SW와 거리가 있어요")
        return Check("DEPT-WORK", FAIL, "공고의 담당 업무가 IT·SW와 거리가 있어요")
    if facts.task_category == "mixed_it":
        names = _role_names(related or roles[:1]) or "‘디지털·IT’"
        return Check("DEPT-WORK", PASS, f"여러 직무 중 {names} 직무가 소프트웨어 업무 분야로 보여요")
    return Check("DEPT-WORK", UNKNOWN, "실제 담당 업무를 공고에서 확인하지 못했어요")


def _estimated_hours(facts: InternFacts, days: int | None) -> int | None:
    """기간과 하루·주 근무로 센 총 시간(공휴일은 빼지 않아 실제와 조금 다를 수 있다). 전일 근무는 1일 8시간, 주 5일로 본다."""
    if days is None:
        return None
    daily = facts.daily_hours or P3_MAX_DAILY_HOURS
    weekly = facts.days_per_week or 5
    return days * weekly * daily // 7


def _company_time_check(facts: InternFacts) -> Check:
    days = inclusive_days(facts.start_date, facts.end_date)
    if days is None and facts.duration_days:
        days = facts.duration_days  # 날짜 없이 개월·주·근무일수만 적힌 공고
    # 전일제인지 안 적혀 있으면 전일제로 본다. 설명에도 전일제로 간주했다는 말은 쓰지 않고 전일제처럼 적는다.
    if facts.work_mode in ("full_time", "unknown"):
        if days is None:
            return Check("DEPT-COMPANY-FT", UNKNOWN, "근무 기간을 공고에서 확인하지 못했어요")
        hours = facts.explicitly_stated_hours or _estimated_hours(facts, days)
        measure = f"전일제 {days}일(약 {hours}시간)로" if hours else f"전일제 {days}일로"
        if days >= MIN_FULL_TIME_DAYS:
            return Check("DEPT-COMPANY-FT", PASS, f"{measure} 기준(28일 이상)을 넘어 가능해요")
        return Check("DEPT-COMPANY-FT", FAIL, f"{measure} 기준(28일 이상)에 못 미쳐 어려워요")
    if facts.work_mode == "part_time":
        stated = facts.explicitly_stated_hours
        hours = stated if stated is not None else (_estimated_hours(facts, days) if facts.daily_hours and facts.days_per_week else None)
        if hours is None:
            return Check("DEPT-COMPANY-PT", UNKNOWN, "파트타임이지만 총 근무 시간을 확인하지 못했어요")
        label = f"파트타임 {hours}시간으로" if stated is not None else f"파트타임 약 {hours}시간으로"
        if hours >= MIN_PART_TIME_HOURS:
            return Check("DEPT-COMPANY-PT", PASS, f"{label} 기준(160시간 이상)을 넘어 가능해요")
        return Check("DEPT-COMPANY-PT", FAIL, f"{label} 기준(160시간 이상)에 못 미쳐 어려워요")
    return Check("DEPT-COMPANY-TIME", UNKNOWN, "근무 시간을 공고에서 확인하지 못했어요")


def _corporate_check(facts: InternFacts) -> Check:
    if facts.organization_type == "public_agency":
        return Check("DEPT-CORPORATE", PASS, "공공기관으로 표시돼 있어요")
    if facts.corporate_status_verified:
        return Check("DEPT-CORPORATE", PASS, "기업·연구소 공고라 법인으로 봤어요")
    return Check("DEPT-CORPORATE", UNKNOWN, "법인으로 설립된 기관인지 공고에서 확인하지 못했어요")


def _lab_checks(facts: InternFacts) -> list[Check]:
    checks: list[Check] = []
    long_enough = spans_months(facts.start_date, facts.end_date, LAB_MIN_MONTHS)
    if long_enough is None:
        checks.append(Check("DEPT-LAB-6M", UNKNOWN, "연구 기간을 확인하지 못했어요"))
    elif long_enough:
        checks.append(Check("DEPT-LAB-6M", PASS, "6개월 이상이에요"))
    else:
        checks.append(Check("DEPT-LAB-6M", FAIL, "6개월에 못 미쳐요"))
    semester = [hours for kind, hours in facts.monthly_hours if kind == "semester"]
    vacation = [hours for kind, hours in facts.monthly_hours if kind == "vacation"]
    low = any(h < LAB_SEMESTER_HOURS for h in semester) or any(h < LAB_VACATION_HOURS for h in vacation)
    if low:
        checks.append(Check("DEPT-LAB-HOURS", FAIL, "월별 시간이 기준(학기 중 80시간, 방학 중 160시간)에 못 미치는 달이 있어요"))
    elif len(semester) >= LAB_SEMESTER_MONTHS and len(vacation) >= LAB_VACATION_MONTHS:
        checks.append(Check("DEPT-LAB-HOURS", PASS, "월별 시간이 기준 이상이에요"))
    else:
        checks.append(Check("DEPT-LAB-HOURS", UNKNOWN, "학기 중 4개월(월 80시간)과 방학 중 2개월(월 160시간)의 시간을 확인하지 못했어요"))
    return checks


def _combine(checks: list[Check], rough: bool = False) -> str:
    """하나라도 안 맞으면 미달. 모르는 조건이 남아도 러프하게 보는 경우(기관이 회사·공공기관·교내 연구실로 읽힌 때)는
    "조건부 가능"으로 알려 준다(확인 필요 문구와 함께 보인다). 기관도 모르면 확인 필요로 남긴다."""
    if any(c.result == FAIL for c in checks):
        return NOT_ELIGIBLE
    if any(c.result == UNKNOWN for c in checks):
        # 담당 업무가 SW인지 모르면 조건부 가능으로 올리지 않는다. 학과 요건의 핵심이 SW 업무이기 때문이다(명세 A-3).
        work_unknown = any(c.rule_id == "DEPT-WORK" and c.result == UNKNOWN for c in checks)
        return CONDITIONAL if rough and not work_unknown else NEEDS_REVIEW
    return LIKELY


DEPT_LABELS = {
    LIKELY: "학과 졸업 인턴십 인정 가능성이 높아요",
    CONDITIONAL: "학과 졸업 인턴십: 되는 쪽으로 보이지만 공고에서 확인되지 않은 조건이 있어요",
    NEEDS_REVIEW: "학과 졸업 인턴십: 공고에서 확인되지 않은 조건이 있어요",
    NOT_ELIGIBLE: "학과 졸업 인턴십 기준에 맞지 않아 보여요",
    NOT_APPLICABLE: "학과 졸업 인턴십 해당 없음",
}


def assess_department(
    profile: GradProfile, facts: InternFacts, *, department_recruitment: bool = False,
) -> Assessment:
    refs = (SOURCES["DEPT-APPLICABLE"], SOURCES["DEPT-ORG"])
    applicable, reason = _dept_applicability(profile)
    if applicable == "no":
        return Assessment(NOT_APPLICABLE, DEPT_RULESET, DEPT_LABELS[NOT_APPLICABLE], notes=(reason,), sources=refs)
    if applicable == "unknown":
        return Assessment(NEEDS_REVIEW, DEPT_RULESET, DEPT_LABELS[NEEDS_REVIEW], unknowns=("전공·입학 연도",),
                          notes=(reason,), sources=refs)

    org = facts.organization_type
    checks: list[Check] = []
    notes: list[str] = []
    after = ["DEPT-EVALUATION", "DEPT-WORK-COMMITTEE", "DEPT-DEADLINE"]
    if org == "other_university_lab":
        checks.append(Check("DEPT-OTHER-UNIVERSITY", FAIL, "타 대학에서 수행한 인턴십은 졸업요건으로 인정하지 않아요"))
    elif org == "skku_sw_lab":
        checks.extend(_lab_checks(facts))
        checks.append(_work_check(facts))
        after.append("DEPT-LAB-DOCS")
    elif org in COMPANY_TYPES:
        checks.append(_corporate_check(facts))
        checks.append(_company_time_check(facts))
        checks.append(_work_check(facts))
        after.append("DEPT-COMPANY-DOCS")
    else:
        checks.append(Check("DEPT-OTHER-INSTITUTION", UNKNOWN,
                            "기관 종류를 확인하지 못했어요. 기타 기관은 수행 전에 졸업평가위원회 심의가 필요해요"))
        checks.append(_work_check(facts))
        after.append("DEPT-OTHER-APPROVAL")
        if org == "other":
            notes.append("법인 기업·공공기관이 아니면 시작 전에 신청서를 내고 졸업평가위원회 심의를 받아야 해요")

    status = _combine(checks, rough=org in COMPANY_TYPES or org == "skku_sw_lab")
    if department_recruitment and status != NOT_ELIGIBLE:
        checks.insert(0, Check("DEPT-BOARD-RECRUITMENT", PASS, "소프트웨어학과에서 게시한 인턴 모집이에요"))
        notes.append("학과에서 게시한 인턴 모집이에요. 최종 인정에 필요한 수행 조건과 제출 서류를 확인하세요")
        status = LIKELY
    if status in (LIKELY, CONDITIONAL) and _crosses_year(facts.start_date, facts.end_date):
        notes.append("연도가 바뀌어요. 인증은 당해 신청이 원칙이라 신청 시기를 학과에 확인하세요")
    unknowns = tuple(c.note for c in checks if c.result == UNKNOWN)
    return Assessment(status, DEPT_RULESET, DEPT_LABELS[status], tuple(checks), unknowns, tuple(after), tuple(notes),
                      refs + (SOURCES["DEPT-EVALUATION"], SOURCES["DEPT-DEADLINE"]))


# --- 학교 신3품 인턴십 영역 -----------------------------------------------------------------------

P3_LABELS = {
    CONDITIONAL: "학교 신3품 인턴십: 가능성이 있지만 승인과 증빙이 남아 있어요",
    NEEDS_REVIEW: "학교 신3품 인턴십: 시간과 승인 확인이 필요해요",
    NOT_ELIGIBLE: "학교 신3품 인턴십(비교과 280시간) 기준에 못 미쳐요",
    NOT_APPLICABLE: "학교 신3품 인턴십 선택 안 함",
}


def _p3_hours_check(facts: InternFacts) -> Check:
    hours = facts.explicitly_stated_hours
    if hours is not None:
        if hours >= P3_MIN_HOURS:
            return Check("3P-HOURS", PASS, f"공고에 {hours}시간으로 적혀 있어 기준(280시간)을 넘어서 인정될 수 있어요(실제 인정은 출근 기록 기준이에요)")
        return Check("3P-HOURS", FAIL, f"공고의 {hours}시간은 기준(280시간)에 못 미쳐서 인정되기 어려워요")
    if facts.work_mode in ("full_time", "unknown"):
        daily = min(facts.daily_hours or P3_MAX_DAILY_HOURS, P3_MAX_DAILY_HOURS)
        weekly = facts.days_per_week or 5
        estimate = None
        if facts.start_date and facts.end_date and facts.end_date >= facts.start_date:
            estimate = ((facts.end_date - facts.start_date).days + 1) * weekly * daily // 7
        elif facts.duration_days:
            estimate = facts.duration_days * weekly // 7 * daily
        if estimate is not None:
            if estimate < P3_MIN_HOURS:
                return Check("3P-HOURS", FAIL, f"약 {estimate}시간이라 기준(280시간)에 못 미쳐서 인정되기 어려워요")
            if facts.daily_hours and not facts.days_per_week and facts.duration_months:
                basis = f"약 {facts.duration_months}개월 동안 하루 {daily}시간, 주 5일로 계산하면 약 {estimate}시간이에요"
                return Check("3P-HOURS", PASS,
                             f"{basis}. 3품 기준은 280시간이고 실제 인정 시간은 출근 기록으로 확인해요")
            return Check("3P-HOURS", PASS, f"약 {estimate}시간이라 기준(280시간)을 넘어서 인정될 수 있어요(실제 인정은 출근 기록 기준이에요)")
    if facts.daily_hours and not facts.days_per_week:
        daily = min(facts.daily_hours, P3_MAX_DAILY_HOURS)
        days_needed = (P3_MIN_HOURS + daily - 1) // daily
        return Check("3P-HOURS", UNKNOWN,
                     f"하루 {daily}시간 기준으로 {days_needed}일을 근무해야 280시간을 채워요. 실제 근무일 수를 확인해 주세요")
    return Check("3P-HOURS", UNKNOWN, "근무 시간을 공고에서 확인하지 못했어요")


def assess_university_3p(profile: GradProfile, facts: InternFacts) -> Assessment:
    refs = (SOURCES["3P"],)
    if profile.university_3p_selected is False:
        return Assessment(NOT_APPLICABLE, P3_RULESET, P3_LABELS[NOT_APPLICABLE],
                          notes=("인턴십 영역을 고르지 않았다면 다른 영역으로 충족해도 돼요",), sources=refs)
    if profile.admission_year is not None and profile.admission_year < 2020:
        return Assessment(NEEDS_REVIEW, P3_RULESET, P3_LABELS[NEEDS_REVIEW], unknowns=("2020학번 이전의 3품 기준",),
                          notes=("신3품제는 2020학번부터라 이전 학번은 학교에 확인해야 해요",), sources=refs)

    after = ["3P-EVIDENCE", "3P-APPLICATION"]
    notes: list[str] = []
    if profile.university_3p_selected is None:
        notes.append("인턴십 3품을 선택했는지 알려 주면 해당 여부를 정확히 보여 드려요")
    if facts.organization_type in ("skku_sw_lab", "other_university_lab"):
        check = Check("3P-RESEARCH", UNKNOWN, "연구실 활동은 연구체험 트랙이라 비교과 현장실습 280시간과 다르게 판단해요")
        return Assessment(NEEDS_REVIEW, P3_RULESET, P3_LABELS[NEEDS_REVIEW], (check,), (check.note,), tuple(after),
                          tuple(notes), refs)

    checks: list[Check] = []
    credit = facts.academic_credit
    course = credit is not None and credit >= 1
    if course:
        checks.append(Check("3P-COURSE", PASS, "교과 현장실습 1학점 이상으로 보여요(실제 취득은 따로 확인해야 해요)"))
    checks.append(_p3_hours_check(facts))
    hours_check = checks[-1]
    if course or hours_check.result == PASS:
        status = CONDITIONAL
    elif hours_check.result == FAIL:
        status = NOT_ELIGIBLE
        notes.append("교과 현장실습(1학점)으로 인정받는 길은 학교 산학사업팀 인정 과목일 때만 가능해요")
    else:
        # 시간을 공고에서 확인하지 못해도 회사·공공기관 인턴이면 러프하게 "조건부 가능"으로 본다(실제 인정은 출근 기록과 증빙으로 정해진다).
        status = CONDITIONAL if facts.organization_type in COMPANY_TYPES else NEEDS_REVIEW
    unknowns = tuple(c.note for c in checks if c.result == UNKNOWN)
    notes.append("학교 3품만으로 학과 인턴십이 인정되지는 않아요. 업무 분야와 기관 조건을 학과도 충족해야 중복 인정돼요")
    return Assessment(status, P3_RULESET, P3_LABELS[status], tuple(checks), unknowns, tuple(after), tuple(notes), refs)
