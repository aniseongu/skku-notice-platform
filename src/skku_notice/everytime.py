# ruff: noqa: E501
# 출처: https://github.com/K-Lunatic/Turtleneck/blob/main/skills/university-agent/integrations/everytime/scripts/everytime.py (MIT)
# MIT License / Copyright (c) 2026 K-Lunatic and contributors
# Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
# documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
# rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
# persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and
# this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED
# "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
"""에브리타임 동아리·학회 모집 글 모으기(사용자 결정 2026-12-22: 약관·robots 위험을 알고 진행).

위 출처의 Client.post / NoRedirect / parse_articles 방식(표준 라이브러리 urllib + XML)만 가져왔다. 시간표·강의·캐시는 쓰지 않는다.

- 사용자가 직접 로그인한 세션의 쿠키(etsid, x-et-device)를 환경변수 SKKU_EVERYTIME_COOKIES("etsid=...; x-et-device=...")로 받는다. 값은 로그에 쓰지 않는다.
- 게시판마다 첫 쪽(20건)만 받고, 이미 저장한 글 id가 나오면 거기서 멈춘다. 본문은 모집 기간이 목록 앞 160자에 없을 때만 실행당 최대 5건 읽고,
  날짜·지원 링크만 뽑은 뒤 버린다. 원문·그림·작성자·전화번호·이메일·오픈채팅 링크는 저장하지 않는다.
- 로그인 풀림(오류 코드 0·-100·-300·-400, account.everytime.kr로 이동, 401·403)은 재시도 없이 EverytimeSessionError로 멈춘다.
"""

import json
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from http.cookiejar import Cookie, CookieJar
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree

from skku_notice import club_recruit
from skku_notice.byok_crypto import decrypt_api_key, encrypt_api_key
from skku_notice.deadline import KST, extract_deadline
from skku_notice.fetch import FetchError

API = "https://api.everytime.kr"
PUBLIC_URL = "https://everytime.kr"
COOKIE_ENV = "SKKU_EVERYTIME_COOKIES"
SESSION_KEY_ENV = "EVERYTIME_SESSION_KEY"   # 관리자 화면(Edge Function ops)이 저장한 세션을 푸는 32바이트 base64url 비밀
SECRET_NAME = "everytime"
SESSION_AAD = "everytime-session"
SESSION_ERROR_CODES = {"0", "-100", "-300", "-400"}
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
LIST_LIMIT = 20
BODY_LIMIT_PER_RUN = 5
MIN_GAP_SECONDS = 1.0
FEDERATION_CATEGORIES = {"연합", "2"}   # 글의 category 속성은 이름("연합"·"교내"·"")이다(숫자 2는 혹시 모를 대비)
APPLY_HOSTS = {"forms.gle", "forms.office.com", "form.naver.com", "tally.so"}
_URL = re.compile(r"https?://[^\s<>\"')\]]+")
_PHONE = re.compile(r"0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}")
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_RANGE = re.compile(r"(?<!\d)(\d{1,2})\s*[./월]\s*(\d{1,2})\s*일?\s*(?:\([월화수목금토일]\))?\s*[~∼～–-]")


class EverytimeError(FetchError):
    """네트워크·응답 오류(보통의 게시판 실패 처리)."""


class EverytimeSessionError(EverytimeError):
    """로그인이 풀렸거나 권한이 없다. 재시도하지 않고 사용자가 다시 로그인해야 한다."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass(frozen=True)
class Article:
    id: str
    board: str
    title: str
    text: str
    created_at: str
    category: str | None = None


def _check_root(payload: bytes) -> ElementTree.Element:
    try:
        root = ElementTree.fromstring(payload)
    except ElementTree.ParseError as error:
        raise EverytimeError("에브리타임 응답을 읽지 못했어요") from error
    if root.tag == "response" and (root.text or "").strip() in SESSION_ERROR_CODES:
        raise EverytimeSessionError("에브리타임 다시 로그인 필요")
    return root


def parse_articles(payload: bytes, board: str) -> list[Article]:
    root = _check_root(payload)
    found = []
    for node in root.findall(".//article"):
        attrs = node.attrib
        number = attrs.get("id") or ""
        if not number.isdigit() or not attrs.get("title"):
            continue
        category = attrs.get("category")
        found.append(Article(number, board, attrs["title"].strip(), (attrs.get("text") or "").strip(),
                             attrs.get("created_at") or "", category))
    return found


def parse_body(payload: bytes) -> str:
    """글 본문. 호출한 쪽이 날짜·지원 링크만 뽑고 버린다(댓글은 읽지 않는다)."""
    node = _check_root(payload).find(".//article")
    return (node.attrib.get("text") or "") if node is not None else ""


TRACKED = ("etsid", "x-et-device")
ACCEPT_LANGUAGE = "ko-KR,ko;q=0.9"
EXPIRY_STEP = 86400   # 만료가 이만큼(1일) 이상 늦춰질 때만 저장해 매시간 쓰지 않는다


_SAFE_COOKIE = re.compile(r"^[\x20-\x7e]*$")
_SAFE_UA = re.compile(r"^[\x20-\x7e]{1,300}$")


def _check_session_values(pairs: dict[str, str], user_agent: str | None) -> None:
    """저장된 값을 다시 확인한다(인쇄 가능한 ASCII, 쿠키 값에 ';' 없음, 줄바꿈 없음). 값은 메시지에 쓰지 않는다."""
    ok = all(
        name and _SAFE_COOKIE.match(name) and _SAFE_COOKIE.match(value) and ";" not in value and "=" not in name
        for name, value in pairs.items())
    if not ok or (user_agent is not None and not _SAFE_UA.match(user_agent)):
        raise EverytimeSessionError("저장된 에브리타임 세션 형식이 올바르지 않아요")


def _parse_header(raw: str) -> dict[str, str]:
    pairs = {}
    for part in raw.split(";"):
        name, sep, value = part.strip().partition("=")
        if sep and name:
            pairs[name] = value
    return pairs


class Client:
    """에브리타임 요청 클라이언트. 쿠키 항아리(CookieJar)로 서버가 돌려주는 Set-Cookie(etsid 교체·만료 연장)를 따라간다.
    값은 로그·예외 어디에도 쓰지 않는다."""

    def __init__(self, cookie_header: str, user_agent: str | None = None, expiries: dict | None = None,
                 extra_handlers: tuple = ()) -> None:
        self.cookie_header = cookie_header
        _check_session_values(_parse_header(cookie_header), user_agent)
        self.user_agent = user_agent or USER_AGENT
        self.stored_ua = user_agent
        self.stored_ciphertext: str | None = None   # 복호화한 저장 행(비교 후 교체에 쓴다)
        self.jar = CookieJar()
        for name, value in _parse_header(cookie_header).items():
            self.jar.set_cookie(Cookie(
                0, name, value, None, False, ".everytime.kr", True, True, "/", True, True, None, True,
                None, None, {}))
        self.initial = {n: (v, (expiries or {}).get(n)) for n, (v, _) in self._current().items()}
        self.opener = build_opener(NoRedirect(), HTTPCookieProcessor(self.jar), *extra_handlers)

    def _current(self) -> dict[str, tuple[str, int | None]]:
        found: dict[str, tuple[str, int | None]] = {}
        for cookie in self.jar:
            if cookie.name in TRACKED and cookie.value is not None and cookie.domain.endswith("everytime.kr"):
                found[cookie.name] = (cookie.value, cookie.expires)
        return found

    def rotated_payload(self) -> str | None:
        """쿠키 값이 바뀌었거나 만료가 하루 이상 늦춰졌으면 저장할 JSON 글, 아니면 None."""
        now = self._current()
        changed = False
        for name, (value, expires) in now.items():
            old_value, old_expires = self.initial.get(name, (None, None))
            if value != old_value:
                changed = True
            elif expires is not None and (old_expires is None or expires - old_expires >= EXPIRY_STEP):
                changed = True
        if not changed or "etsid" not in now:
            return None
        return session_payload(
            now["etsid"][0], now.get("x-et-device", (None, None))[0], self.stored_ua,
            {n: e for n, (_, e) in now.items() if e is not None})

    def post(self, path: str, params: dict, *, referer: str) -> bytes:
        request = Request(API + path, data=urlencode(params).encode(), headers={
            "User-Agent": self.user_agent,
            "Accept": "application/xml,text/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": ACCEPT_LANGUAGE,
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "Origin": PUBLIC_URL, "Referer": referer,
        })
        try:
            with self.opener.open(request, timeout=20) as response:
                if urlsplit(response.geturl()).hostname != "api.everytime.kr":
                    raise EverytimeSessionError("에브리타임 다시 로그인 필요")
                return response.read()
        except HTTPError as error:
            if error.code in (301, 302, 303, 307, 308, 401, 403):
                raise EverytimeSessionError("에브리타임 다시 로그인 필요") from None
            raise EverytimeError(f"에브리타임 응답 {error.code}") from None
        except ValueError:
            # 머리글 값이 잘못됐을 때 urllib·http.client가 던진다(값은 메시지에 없다).
            raise EverytimeSessionError("저장된 에브리타임 세션 형식이 올바르지 않아요") from None
        except (URLError, OSError) as error:
            raise EverytimeError("에브리타임에 연결하지 못했어요") from error

    def board(self, board_id: str) -> list[Article]:
        data = {"id": board_id, "limit_num": LIST_LIMIT, "start_num": 0, "moiminfo": "true"}
        return parse_articles(self.post("/find/board/article/list", data, referer=f"{PUBLIC_URL}/{board_id}"), board_id)

    def body(self, article: Article) -> str:
        data = {"id": article.id, "limit_num": -1, "articleInfo": "true", "moiminfo": "true"}
        referer = f"{PUBLIC_URL}/{article.board}/v/{article.id}"
        return parse_body(self.post("/find/board/comment/list", data, referer=referer))


def client_from_cookie(raw: str, extra_handlers: tuple = ()) -> Client | None:
    """"etsid=...; x-et-device=..." 글에서 클라이언트를 만든다. etsid가 없으면 None. 값은 어디에도 쓰지 않는다."""
    raw = (raw or "").strip()
    if not raw or "etsid=" not in raw:
        return None
    return Client(raw, extra_handlers=extra_handlers)


def client_from_env() -> Client | None:
    """환경변수가 없거나 etsid가 없으면 None(조용히 건너뛴다)."""
    return client_from_cookie(os.environ.get(COOKIE_ENV, ""))


def session_payload(etsid: str, device: str | None, ua: str | None, expiries: dict | None = None) -> str:
    """관리자 함수(ops)와 같은 JSON 형식: {etsid, x_et_device, ua, exp}. 빈 값은 넣지 않는다."""
    data: dict = {"etsid": etsid}
    if device:
        data["x_et_device"] = device
    if ua:
        data["ua"] = ua
    if expiries:
        data["exp"] = {k: int(v) for k, v in expiries.items()}
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def client_from_secret(plaintext: str, extra_handlers: tuple = ()) -> Client | None:
    """저장된 세션 글에서 클라이언트를 만든다. JSON({etsid,...})과 예전 쿠키 머리글 형식("etsid=...; ...")을 모두 읽는다."""
    text = (plaintext or "").strip()
    if not text.startswith("{"):
        return client_from_cookie(text, extra_handlers)
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if not isinstance(data, dict) or not isinstance(data.get("etsid"), str) or not data["etsid"]:
        return None
    device = data.get("x_et_device")
    fields = {"etsid": data["etsid"], **({"x-et-device": device} if isinstance(device, str) else {})}
    _check_session_values(fields, None)
    header = f"etsid={data['etsid']}"
    if isinstance(device, str) and device:
        header += f"; x-et-device={device}"
    ua = data.get("ua")
    exp = data.get("exp") if isinstance(data.get("exp"), dict) else None
    return Client(header, ua if isinstance(ua, str) and ua else None, exp, extra_handlers)


def encrypt_session(session_key: str, payload: str) -> str:
    return encrypt_api_key(session_key, SESSION_AAD, payload, os.urandom(12))


def decrypt_session(session_key: str, stored: str) -> str:
    """관리자 화면이 저장한 암호문을 푼다(AES-GCM, AAD 'everytime-session'). 실패하면 ByokCryptoError(비밀은 메시지에 없다)."""
    return decrypt_api_key(session_key, SESSION_AAD, stored)


def _clean(text: str) -> str:
    """저장하는 글자에서 링크·전화번호·이메일을 뺀다(오픈채팅 링크 포함)."""
    return " ".join(_EMAIL.sub("", _PHONE.sub("", _URL.sub("", text))).split())


def allowed_apply_url(url: str) -> bool:
    """신청서 주소로 쓸 수 있는 https 주소인가. 호스트를 정확히 비교한다(접두어 비교·단축 주소는 쓰지 않는다)."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or parts.username or parts.password or port is not None or not host:
        return False
    if host == "docs.google.com":
        segments = parts.path.split("/")
        return parts.path.startswith("/forms/") and ".." not in segments and "." not in segments
    return host in APPLY_HOSTS or host.endswith(".typeform.com")


def apply_link(text: str) -> str | None:
    for url in _URL.findall(text):
        url = url.rstrip(".,")
        if allowed_apply_url(url):
            return url
    return None


def _posted(article: Article, now: datetime) -> datetime:
    try:
        return datetime.fromisoformat(article.created_at).replace(tzinfo=KST)
    except ValueError:
        return now


def _summary(start: tuple[int, int] | None, close: datetime | None, always: bool, link: bool) -> str:
    parts = []
    if always:
        parts.append("상시 모집")
    elif close:
        first = f"{start[0]:02d}.{start[1]:02d}" if start else ""
        parts.append(f"모집 기간 {first}~{close.strftime('%m.%d')}" if first else f"모집 마감 {close.strftime('%m.%d')}")
    parts.append("지원 링크 있음" if link else "에브리타임에서 확인")
    return " · ".join(parts)


def _row(article: Article, text: str, now: datetime, clubs: list[dict]) -> dict:
    posted = _posted(article, now)
    title = _clean(article.title)
    close = extract_deadline(f"{title} {text}", posted.date())
    always = bool(club_recruit._ALWAYS.search(f"{title} {text}"))
    span = _RANGE.search(text) or _RANGE.search(title)
    start = (int(span[1]), int(span[2])) if span else None
    link = apply_link(text)
    club = club_recruit.match_club_row(f"{title} {article.text[:LIST_TEXT]}", clubs)
    tags = ("연합",) if (article.category or "").strip() in FEDERATION_CATEGORIES else ()
    category = club_recruit.classify_category(f"{title} {article.text[:LIST_TEXT]}", club.get("kind") if club else None, tags)
    url = f"{PUBLIC_URL}/{article.board}/v/{article.id}"
    return {
        "origin": "everytime", "origin_post_id": article.id, "article_no": article.id, "title": title[:300], "url": url,
        "posted_on": posted.date().isoformat(), "starts_on": posted.date().isoformat(),
        "deadline": close.isoformat() if close else None, "always_open": always,
        "club_id": club["id"] if club else None, "category": category,
        "flagged": club_recruit.screen_flag(f"{title} {article.text} {text}") or (club or {}).get("flagged"),
        "apply_url": link or url,
        "body": _summary(start, close, always, link is not None),
    }


LIST_TEXT = 160


def _norm(text: str) -> str:
    return re.sub(r"[^0-9a-z가-힣]+", "", text.lower())


def _school_dup_key(row: dict, club: dict | None, candidates: list[dict]) -> str | None:
    """같은 동아리의 학교 공지(게시일 ±3일, 모집 글, 마감이 둘 다 있으면 같은 날)의 dup_key. 이미 받아 둔 후보에서만 찾는다."""
    name = _norm((club or {}).get("name") or "")
    if len(name) < 3:
        return None
    day = datetime.fromisoformat(row["posted_on"]).date()
    close = row["deadline"][:10] if row.get("deadline") else None
    for item in candidates:
        try:
            gap = abs((datetime.fromisoformat(str(item["posted_on"])[:10]).date() - day).days)
        except (KeyError, ValueError):
            continue
        if gap > 3 or not item.get("dup_key") or name not in _norm(item.get("title") or ""):
            continue
        if not club_recruit.is_club_recruitment(item.get("title") or ""):
            continue
        if close and item.get("deadline") and str(item["deadline"])[:10] != close:
            continue
        return item["dup_key"]
    return None


def collect(client, store, now: datetime, boards: list[dict], clubs: list[dict] | None = None,
            *, sleep: Callable[[float], None] = time.sleep) -> list[dict]:
    """게시판마다 첫 쪽만 확인해 모집 글 행(club_upsert_posts 형식)을 돌려준다. 세션 오류는 그대로 올린다."""
    rows: list[dict] = []
    clubs = clubs or []
    bodies_left = BODY_LIMIT_PER_RUN
    last = [None]
    candidates: list[dict] | None = None   # 학교 공지 후보는 실행당 한 번만 받는다

    def pace():
        if last[0] is not None:
            sleep(max(0.0, MIN_GAP_SECONDS - (time.monotonic() - last[0])))
        last[0] = time.monotonic()

    for board in boards[:2]:
        board_id = str(board["id"])
        pace()
        articles = client.board(board_id)[:LIST_LIMIT]
        seen = store.club_seen_posts([a.id for a in articles]) if articles else set()
        for article in articles:
            if article.id in seen:
                break
            head = f"{article.title}\n{article.text[:LIST_TEXT]}"
            if not club_recruit.is_club_recruitment(article.title, article.text[:LIST_TEXT]):
                continue
            posted = _posted(article, now)
            text = article.text[:LIST_TEXT]
            dated = extract_deadline(head, posted.date()) or club_recruit._ALWAYS.search(head)
            if not dated:
                if bodies_left <= 0:
                    continue   # 본문을 읽을 몫이 없으면 저장도 '본 글' 표시도 하지 않는다. 다음 실행에서 다시 본다.
                bodies_left -= 1
                pace()
                text = client.body(article)
            row = _row(article, text, now, clubs)
            # 같은 동아리의 학교 공지가 3일 안에 있으면 그 공지의 dup_key를 받아 같은 글(사본)로 묶는다(기존 사본 규칙을 그대로 쓴다).
            club = next((c for c in clubs if c["id"] == row["club_id"]), None)
            if club is not None and candidates is None:
                candidates = store.club_school_candidates(now.date() - timedelta(days=14), now.date() + timedelta(days=1))
            school = _school_dup_key(row, club, candidates or []) if club is not None else None
            if school:
                row["dup_key"] = school
            rows.append(row)
    return rows

