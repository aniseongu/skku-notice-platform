# ruff: noqa: E501
"""성균관대 동아리 목록 파서(중앙동아리 2쪽 + 학과·단과대 club.do 7쪽).

학교 공개 페이지의 이름·소개·SNS 링크·모집 시기 문장만 뽑는다. 회장·부회장·대표·지도교수 이름, 전화번호,
이메일, @계정 이름은 저장하지 않는다(strip_personal이 소개와 모집 문장에서 지운다).
"""

import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from selectolax.lexbor import LexborHTMLParser

from skku_notice.club_recruit import screen_flag
from skku_notice.parse import ParseError

SUMMARY_MAX = 200
HINT_MAX = 120
MAX_LINKS = 10

# ── 개인정보 제거 ──
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_PHONE = re.compile(r"(?<!\d)(?:0\d{1,2}|\+82[- .]?\d{1,2})[-. )]?\d{3,4}[-. ]?\d{4}(?!\d)")
_PHONE_LABEL = r"(?:(?:문의|연락처|연락|전화번호|전화|TEL|Tel|tel|이메일|메일|E-?mail|e-?mail)\s*[:：]?\s*)?"
_HANDLE = re.compile(r"(?<![\w.])@[\w.]{2,30}")
_ROLE = r"(?:부회장|회장단|회장|학회장|동아리장|대표자|대표|총무|부장|간사|단장|지도\s*교수|지도교수|지도\s*교수님)"
# 역할 + 구분 기호 + 이름들: "회장-고길동, 부회장-김철수", "회장 : 박영희", "지도교수-강감찬 교수님(기계공학부)"
_ROLE_SEP = re.compile(
    rf"{_ROLE}\s*[-:：–]\s*[가-힣]{{2,4}}(?:\s*교수님|\s*교수|\s*님)?(?:\s*\([^)]{{0,40}}\))?"
)
# 괄호 안에 역할이 있는 덩어리는 통째로: "(대표 - 21시각 이순신)"
_ROLE_PAREN = re.compile(rf"\([^()]*{_ROLE}[^()]*\)")
_NOT_NAME = {"선출", "선거", "선발", "모집", "소개", "문의", "연락", "직속", "중심", "주관", "이하", "단체"}
_ROLE_BARE = re.compile(
    rf"{_ROLE}\s+([가-힣]{{2,4}})(?=\s*(?:입니다|이에요|이다|이고|이며|\(|,|\)|$|[.!:：]))"
)
_PROFESSOR = re.compile(r"(?<![가-힣])([가-힣]{2,4})\s*교수(?:님)?")
_PROF_KEEP_SUFFIX = "부과원대교실팀단"
_PROF_KEEP = {"지도", "담당", "학과", "전임", "외래", "석좌", "명예", "겸임", "객원", "특임", "해당", "여러", "다른"}
_LABEL_TAIL = re.compile(r"(?:문의|연락처|연락|인스타그램|인스타|SNS)\s*[:：]\s*(?=$|[,\n])")


def _professor(match: re.Match) -> str:
    name = match.group(1)
    if name in _PROF_KEEP or name[-1] in _PROF_KEEP_SUFFIX:
        return match.group(0)
    return "교수님"


def strip_personal(text: str) -> str:
    """이름·전화·이메일·@계정을 지운 문장. 지운 자리는 정리해 문장이 어색하지 않게 한다."""
    text = _ROLE_PAREN.sub("", text)
    text = re.sub(_PHONE_LABEL + _EMAIL.pattern, "", text)
    text = re.sub(_PHONE_LABEL + _PHONE.pattern, "", text)
    text = _ROLE_SEP.sub("", text)
    text = _ROLE_BARE.sub(lambda m: m.group(0) if m.group(1) in _NOT_NAME else "", text)
    text = _PROFESSOR.sub(_professor, text)
    text = _HANDLE.sub("", text)
    text = _LABEL_TAIL.sub("", text)
    text = re.sub(r"\(\s*[,;/ ]*\)", "", text)
    text = re.sub(r"\s*,\s*(?=[,)]|$)", "", text)
    return re.sub(r"[ \t]{2,}", " ", text).strip(" ,;:：·-")


# ── 문장 고르기 ──
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?。])\s+|\n+")
_GREETING = re.compile(r"^(?:안녕|반갑|환영)")
_HINT = re.compile(
    r"모집\s*기간|상시\s*모집|수시\s*모집|정기\s*모집|(?:신입|부원|회원|동아리원|단원)\s*모집|가입\s*신청|리크루팅"
    r"|\d{1,2}\s*월[^.\n]{0,20}모집|모집[^.\n]{0,20}\d{1,2}\s*월"
)


def _sentences(text: str, join: bool = False) -> list[str]:
    # 문장 끝 부호 없이 줄만 바뀐 곳은 한 문장으로 잇는다(학교 편집기가 한 문장을 여러 <p>로 나눈다).
    text = re.sub(r"(?<![.!?。~])\n+(?=\S)", " ", text.strip()) if join else text
    return [s.strip(" \t\"'“”‘’「」") for s in _SENTENCE_SPLIT.split(text) if s.strip()]


def first_sentence(text: str) -> str:
    sentences = [s for s in _sentences(strip_personal(text), join=True) if not _GREETING.match(s)]
    for sentence in sentences:
        if len(sentence) >= 8:
            return sentence[:SUMMARY_MAX].rstrip()
    return sentences[0][:SUMMARY_MAX] if sentences and len(sentences[0]) >= 3 else ""


def recruit_hint(text: str) -> str:
    """모집 시기에 대한 문장(모집기간·상시·정기·N월)만 최대 두 개."""
    picked = []
    for sentence in _sentences(text):
        if _HINT.search(sentence):
            clean = strip_personal(sentence)
            if len(clean) >= 4 and clean not in picked:
                picked.append(clean[:80])
        if len(picked) == 2:
            break
    return " / ".join(picked)[:HINT_MAX]


# ── 링크 ──
_HTTPS_UPGRADE = ("instagram.com", "naver.com", "kakao.com", "youtube.com", "daum.net", "facebook.com")


def _host_is(host: str, *names: str) -> bool:
    return any(host == n or host.endswith("." + n) for n in names)


def classify_link(url: str) -> dict | None:
    """https 링크만 {type, url}로. 알려진 호스트는 http를 https로 올리고 나머지 http·기타 스킴은 버린다."""
    url = url.strip()
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if parts.scheme == "http" and any(_host_is(host, h) for h in _HTTPS_UPGRADE):
        parts = parts._replace(scheme="https")
    if parts.scheme != "https" or not host or parts.username or parts.password or len(url) > 300:
        return None
    if _host_is(host, "instagram.com"):
        kind = "instagram"
    elif _host_is(host, "cafe.naver.com", "cafe.daum.net", "club.cyworld.com"):
        kind = "cafe"
    elif _host_is(host, "kakao.com"):
        kind = "kakao"
    elif _host_is(host, "youtube.com", "youtu.be", "facebook.com", "twitter.com", "x.com", "linktr.ee"):
        kind = "other"
    else:
        kind = "homepage"
    return {"type": kind, "url": parts.geturl()}


def _links(urls: list[str]) -> list[dict]:
    seen, links = set(), []
    for raw in urls:
        link = classify_link(raw)
        if link and link["url"] not in seen:
            seen.add(link["url"])
            links.append(link)
    return links[:MAX_LINKS]


@dataclass(frozen=True)
class Club:
    name: str
    kind: str            # central | college | academic(학회)
    campus: str | None   # 인사 | 자과 | None
    org: str | None
    summary: str
    links: tuple
    recruit_hint: str
    source_url: str
    flagged: str | None = None   # religion | politics: 기본 목록에서만 뺀다

    def row(self) -> dict:
        return {"name": self.name, "kind": self.kind, "campus": self.campus, "org": self.org,
                "summary": self.summary, "links": list(self.links), "recruit_hint": self.recruit_hint,
                "source_url": self.source_url, "flagged": self.flagged}


def _clean_name(raw: str) -> str:
    name = re.sub(r"\s+", " ", raw).strip()
    # "다빈치 (전시회 관련 동아리)"처럼 이름 뒤에 붙은 분류 괄호는 뺀다.
    return (re.sub(r"\s*\([^()]*(?:동아리|학회|소모임)\)$", "", name) or name)[:80]


def _text(node) -> str:
    return node.text(separator="\n", strip=True) if node is not None else ""


def _club(name: str, kind: str, campus: str | None, org: str | None, intro: str, urls: list[str],
          source_url: str) -> Club:
    name, summary = _clean_name(name), first_sentence(intro)
    if kind == "college" and ("학회" in name or "학회" in summary):
        kind = "academic"   # 학과 쪽에서도 학회라고 밝힌 곳은 따로 나눈다(중앙동아리는 그대로 central)
    return Club(name, kind, campus, org, summary, tuple(_links(urls)), recruit_hint(intro), source_url,
                screen_flag(f"{name} {summary} {intro[:300]}"))


def parse_central(html: str, source_url: str, campus: str) -> list[Club]:
    """stuOrgan01/02.do: li > div.stuOrg_txtWrap h4(이름), pre(소개), a.stuOrg_homeBtn(SNS)."""
    clubs = []
    for item in LexborHTMLParser(html).css("ul.stuOrg_list > li"):
        name = item.css_first("h4")
        if name is None or not name.text(strip=True):
            continue
        link = item.css_first("a.stuOrg_homeBtn")
        urls = [link.attributes.get("href") or ""] if link else []
        clubs.append(_club(name.text(strip=True), "central", campus, None, _text(item.css_first("pre")),
                           urls, source_url))
    if not clubs:
        raise ParseError("central club list empty")
    return clubs


_CAT = re.compile(r"^\[(.+?)\]\s*")


def parse_department(html: str, source_url: str, org: str) -> list[Club]:
    """학과·단과대 club.do. 세 가지 모양: dl.board-thumb-content-wrap(6쪽), div.dp-box(정보통신대학)."""
    tree = LexborHTMLParser(html)
    clubs = []
    for item in tree.css("dl.board-thumb-content-wrap"):
        title = item.css_first("dt.board-thumb-content-title h2")
        if title is None:
            continue
        sub_org = org
        category = title.css_first("span.board-cat")
        if category is not None:
            found = _CAT.match(category.text(strip=True))
            sub_org = (found.group(1) if found else category.text(strip=True).strip("[]")) or org
        for extra in title.css("span.board-cat, p"):
            extra.decompose()
        body = item.css_first("div.fr-view")
        if body is not None:
            for heading in body.css("h5, h4, h3"):
                heading.decompose()
        urls = [a.attributes.get("href") or "" for a in item.css("div.hompage a")]
        urls += [a.attributes.get("href") or "" for a in (body.css("a[href]") if body is not None else [])]
        urls += [a.attributes.get("href") or "" for a in item.css("li.sns_txt a")]
        if _clean_name(title.text(strip=True)):
            clubs.append(_club(title.text(strip=True), "college", None, sub_org, _text(body), urls, source_url))
    for box in tree.css("div.dp-box"):
        title = box.css_first("p.tit")
        if title is None:
            continue
        name = re.sub(r"\s*\([^)]*동아리\)\s*$", "", title.text(separator=" ", strip=True)).strip()
        intro = box.css_first("div.right-box p")
        urls = [a.attributes.get("href") or "" for a in box.css("ul li a")]
        if name:
            clubs.append(_club(name, "college", None, org, _text(intro), urls, source_url))
    if not clubs:
        raise ParseError("department club list empty")
    return clubs


def parse_directory(html: str, source: dict) -> list[Club]:
    """config의 clubs.directory 항목 하나({url, layout: central|department, campus, org})를 해석한다."""
    layout = source.get("layout")
    if layout == "central":
        return parse_central(html, source["url"], source["campus"])
    if layout == "department":
        return parse_department(html, source["url"], source["org"])
    raise ParseError("unknown club directory layout")
