# ruff: noqa: E501
"""동아리·학회·소모임 모집 공고 분류(규칙 기반, AI·사용자 키 사용 안 함).

- 학교 공지: 새로 저장된 글의 제목(과 본문 첫머리)이 동아리 모집인지 가른다.
- 링커리어 동아리 분류(activityTypeID 2, 링커리어 /list/club 페이지가 쓰는 값): 대외활동(2가 아닌 값)·공모전과 섞지 않는다.

판단 기준과 한계(2026-12-22 운영 제목 확인):
- 포함: 동아리·소모임·리크루팅·부원·동아리원, 그리고 학회·크루·스터디는 "신입/부원/회원/N기" 같은 회원 말과 함께 모집할 때.
- 제외: 장학회·장학생, 학술대회·논문·발표 같은 학술 행사(외부 학회의 논문 모집), 자치기구·지원사업·공모·입주처럼
  기관이 단체를 모으는 공고(예: "천천청소년청년센터 자치기구 및 동아리 모집 안내"는 학생이 부원으로 지원하는 글이 아니라
  기관이 동아리 단체를 모으는 글이라 제외한다).
"""

import re
from dataclasses import dataclass
from datetime import date, datetime

from skku_notice.deadline import KST, extract_deadline

BODY_HEAD = 300
MIN_NAME_LEN = 3

_CLUB_WORD = re.compile(r"동아리|소모임|리크루팅|부원|동아리원|club(?!\w)|클럽", re.I)
_SOFT_WORD = re.compile(r"학회|크루|스터디|연합\s*학술")
_MEMBER_WORD = re.compile(r"신입|부원|회원|기수|\d+\s*기|리크루팅|동아리원|단원|멤버|팀원")
_RECRUIT = re.compile(r"모집|리크루팅|지원\s*받|선발|가입\s*신청")
_EXCLUDE = re.compile(
    r"장학회|장학생|장학금|학술대회|학술\s*발표|논문|발표\s*모집|심포지엄|학술지|자치기구|지원\s*사업|공모|입주|후원|협찬"
    r"|동아리방\s*(?:배정|신청)|동아리\s*(?:박람회|연합회)\s*(?:부스|참가\s*단체)"
)
_ALWAYS = re.compile(r"상시\s*(?:모집|지원|가입)|수시\s*(?:모집|지원|가입)|연중\s*모집|(?:채용|충원|선발)\s*시\s*까지")
_NAME_CLEAN = re.compile(r"[\s\-_.·]+")


# ── 분류(category)와 기본 목록 걸러내기 ──
CATEGORIES = ("central", "college", "academic", "federation", "unknown")
# 한 곳에 모아 둔 종교·정치 말. 걸리면 flagged에 사유만 적고 기본 목록에서 뺀다(데이터는 지우지 않는다).
# 단순 일치라 다른 단어 속의 같은 글자는 가려내지 못한다. 알려진 오탐만 (?!…)로 막는다(예: 정당한, 예수금).
FLAG_WORDS = {
    "religion": re.compile(
        r"선교|교회|성경|기독|예수(?!금)|복음|예배|전도|(?<![A-Za-z])(?:CCC|IVF|UBF|JDM)(?![A-Za-z])|네비게이토|신앙", re.I),
    "politics": re.compile(r"정당(?![한하])|청년당|당원|정치\s*캠프|선거\s*캠프|(?:더불어)?민주당|국민의힘|정의당|진보당"),
}
_FED_CUE = re.compile(r"연합\s*(?:동아리|학술|문화|봉사|스터디|창업)?|타\s*대생|타\s*대학|여러\s*대학|전국\s*대학|대학\s*연합")
_CENTRAL_CUE = re.compile(r"중앙\s*동아리")
_COLLEGE_CUE = re.compile(r"(?:학과|학부|단과대학?|[가-힣]{2,}대학?)\s*(?:동아리|소모임)")
_ACADEMIC_CUE = re.compile(r"([가-힣A-Za-z0-9]*)학회")
_EXTERNAL_SOCIETY = re.compile(r"^(?:한국|대한|국제|세계|사단법인|\(사\))|협회")
_ACADEMIC_EVENT = re.compile(r"학술대회|학술\s*발표|논문|심포지엄")


def screen_flag(text: str) -> str | None:
    for reason, pattern in FLAG_WORDS.items():
        if pattern.search(text):
            return reason
    return None


def classify_category(text: str, club_kind: str | None = None, tags: tuple[str, ...] = ()) -> str:
    """연결된 동아리의 kind가 있으면 그것을, 없으면 글의 말로 분류한다.
    우선순위: 연합 → 중앙동아리 → 학과·단과대 동아리 → 교내 학회(외부 학회·학술행사 제외) → unknown."""
    if club_kind in CATEGORIES and club_kind != "unknown":
        return club_kind
    if any("연합" in tag for tag in tags) or _FED_CUE.search(text):
        return "federation"
    if _CENTRAL_CUE.search(text):
        return "central"
    if _COLLEGE_CUE.search(text):
        return "college"
    if not _ACADEMIC_EVENT.search(text):
        for found in _ACADEMIC_CUE.finditer(text):
            if not _EXTERNAL_SOCIETY.search(found.group(1)):
                return "academic"
    return "unknown"


def default_visible(row: dict) -> bool:
    """기본 목록·알림 대상인가: 외부 연합(낮은 우선순위)과 종교·정치로 표시된 행은 뺀다. 저장은 그대로 한다."""
    return row.get("category") != "federation" and not row.get("flagged")


@dataclass(frozen=True)
class Recruitment:
    title: str
    starts_on: date
    ends_at: datetime | None
    always_open: bool
    club_name: str | None = None


def _to_date(value: object) -> date:
    return value if isinstance(value, date) and not isinstance(value, datetime) else datetime.fromisoformat(str(value)).date()


def is_club_recruitment(title: str, body: str | None = None) -> bool:
    """제목(+본문 첫머리)이 동아리·학회·소모임의 부원 모집인가."""
    head = (body or "")[:BODY_HEAD]
    if _EXCLUDE.search(title):
        return False
    if not _RECRUIT.search(title):
        return False
    if _CLUB_WORD.search(title):
        return not _EXCLUDE.search(head) or bool(_MEMBER_WORD.search(title))
    if _SOFT_WORD.search(title):
        return bool(_MEMBER_WORD.search(title)) and not _EXCLUDE.search(head)
    # 제목에는 모집만 있고 본문 첫머리가 동아리를 말하는 경우("2027 신입 모집 안내").
    return bool(_MEMBER_WORD.search(title) and _CLUB_WORD.search(head) and not _EXCLUDE.search(head))


def _normalize(text: str) -> str:
    return _NAME_CLEAN.sub("", text).lower()


def match_club(text: str, clubs: list[dict]) -> int | None:
    found = match_club_row(text, clubs)
    return found["id"] if found else None


def match_club_row(text: str, clubs: list[dict]) -> dict | None:
    """동아리 이름이 글에 들어 있으면 그 행. 짧은 이름은 건너뛰고, 가장 긴 이름이 하나일 때만 연결한다."""
    haystack = _normalize(text)
    best_len, found = 0, []
    for club in clubs:
        name = _normalize(str(club.get("name") or ""))
        if len(name) < MIN_NAME_LEN or name not in haystack:
            continue
        if name.isascii() and not re.search(rf"(?<![a-z0-9]){re.escape(name)}(?![a-z0-9])", haystack):
            continue
        if len(name) > best_len:
            best_len, found = len(name), [club]
        elif len(name) == best_len and all(club["id"] != other["id"] for other in found):
            found.append(club)
    return found[0] if len(found) == 1 else None


def classify_school_notice(title: str, posted_on: object, body: str | None = None) -> Recruitment | None:
    if not is_club_recruitment(title, body):
        return None
    posted = _to_date(posted_on)
    head = (body or "")[:BODY_HEAD]
    ends = extract_deadline(title, posted) or extract_deadline(head, posted)
    return Recruitment(title.strip(), posted, ends, bool(_ALWAYS.search(title) or _ALWAYS.search(head)))


def school_rows(notices: list[dict], clubs: list[dict]) -> list[dict]:
    """이번에 새로 저장된 학교 공지 행 → club_upsert_posts 행. 공지는 복사하지 않고 정보만 덧붙인다(origin school_notice).
    deadline은 DB가 비어 있을 때만 채운다."""
    rows = []
    for notice in notices:
        found = classify_school_notice(notice.get("title") or "", notice.get("posted_on"), notice.get("body"))
        url = notice.get("url") or ""
        if not found or not url.startswith("https://") or not notice.get("id"):
            continue
        club = match_club_row(found.title, clubs)
        text = f"{found.title} {(notice.get('body') or '')[:BODY_HEAD]}"
        rows.append({
            "origin": "school_notice",
            "origin_post_id": None,
            "notice_id": notice["id"],
            "club_id": club["id"] if club else None,
            "category": classify_category(text, club.get("kind") if club else None),
            "flagged": screen_flag(text) or (club or {}).get("flagged"),
            "apply_url": url,
            "starts_on": found.starts_on.isoformat(),
            "deadline": found.ends_at.isoformat() if found.ends_at else None,
            "always_open": found.always_open,
        })
    return rows


# ── 링커리어 동아리 ──
LK_CLUB_TYPE_ID = "2"
LK_CLUB_LIMIT = 30
LK_CLUB_QUERY = (
    "query($f:ActivityFilter,$o:ActivityOrder,$p:Pagination)"
    "{activities(filterBy:$f,orderBy:$o,pagination:$p)"
    "{nodes{id title organizationName recruitStartAt recruitCloseAt activityTypeID categories{name}}}}"
)
# 같은 분류에 섞여 올라오는 레슨·강의류는 동아리 모집 말이 없으면 거른다.
_LK_CLUB_WORD = re.compile(r"동아리|club|클럽|학회|소모임|스터디|크루|팀원|부원|회원", re.I)


_SKKU_ONLY = re.compile(r"성균관대(?:학교)?\s*(?:재학생|학우|학생|전용|단독|동아리)|SKKU\s*(?:only|전용)|성대\s*(?:재학생|전용)", re.I)


def summary_line(start: datetime | None, close: datetime | None, always: bool) -> str:
    """원문 대신 쓰는 한 줄(추출한 기간만)."""
    parts = []
    if always:
        parts.append("상시 모집")
    elif start or close:
        parts.append("모집 기간 " + (start.strftime("%m.%d") if start else "") + "~" + (close.strftime("%m.%d") if close else ""))
    parts.append("링커리어에서 지원")
    return " · ".join(parts)


def _ms(value: object) -> datetime | None:
    return datetime.fromtimestamp(value / 1000, KST) if isinstance(value, int | float) and value > 0 else None


def linkareer_clubs(post, now: datetime, clubs: list[dict] | None = None) -> list[dict]:
    """링커리어 동아리 목록 한 쪽 → club_recruitments upsert 행. 요청은 한 번이다."""
    from skku_notice.jobs import LK_API, LK_HEADERS

    variables = {"f": {"activityTypeID": LK_CLUB_TYPE_ID, "status": "OPEN"},
                 "o": {"direction": "DESC", "field": "RECENT"}, "p": {"page": 1, "pageSize": LK_CLUB_LIMIT}}
    response = post(LK_API, {"query": LK_CLUB_QUERY, "variables": variables}, LK_HEADERS)
    if response.get("errors"):
        raise ValueError("linkareer API error")
    nodes = response["data"]["activities"]["nodes"]
    if not isinstance(nodes, list):
        raise ValueError("invalid linkareer list")
    rows = []
    for node in nodes:
        number = str(node.get("id"))
        if not number.isdigit() or len(number) > 20 or not node.get("title"):
            continue
        # 응답이 다른 분류(대외활동·공모전 등)를 섞어 보내면 받지 않는다.
        if str(node.get("activityTypeID", LK_CLUB_TYPE_ID)) != LK_CLUB_TYPE_ID:
            continue
        close, start = _ms(node.get("recruitCloseAt")), _ms(node.get("recruitStartAt"))
        if close and close < now:
            continue
        title = node["title"].strip()
        if not _LK_CLUB_WORD.search(title):
            continue
        company = node.get("organizationName") or ""
        label = f"[{company}] {title}" if company and company not in title else title
        url = f"https://linkareer.com/activity/{number}"
        club = match_club_row(label, clubs or [])
        tags = tuple(c.get("name") or "" for c in node.get("categories") or [])
        category = classify_category(label, club.get("kind") if club else None, tags)
        if category == "unknown" and not _SKKU_ONLY.search(label):
            category = "federation"   # 링커리어 동아리는 기본이 외부 연합. 글이 성균관대 전용이라고 분명히 말할 때만 교내로 본다.
        always = bool(_ALWAYS.search(title))
        rows.append({
            "origin": "linkareer",
            "origin_post_id": number,
            "article_no": number,
            "title": label[:300],
            "url": url,
            "posted_on": (start or now).date().isoformat(),
            "starts_on": (start or now).date().isoformat(),
            "deadline": close.isoformat() if close else None,
            "always_open": always,
            "club_id": club["id"] if club else None,
            "category": category,
            "flagged": screen_flag(label) or (club or {}).get("flagged"),
            "apply_url": url,
            # 원문 본문·그림·작성자는 저장하지 않는다. 추출한 항목만 한 줄로 적는다.
            "body": summary_line(start, close, always),
        })
    return rows
