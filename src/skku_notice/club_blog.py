# ruff: noqa: E501
"""동아리 공식 블로그 RSS(네이버 블로그·티스토리)에서 부원 모집 글을 모은다.

- 대상은 학교 동아리 목록(clubs.links)에 적힌 블로그뿐이다. 임의 주소는 받지 않는다.
- 하루 한 번, 하루 30개 피드까지, 요청 사이 1초 이상, 실패해도 같은 실행에서 다시 시도하지 않는다.
- 저장하는 것은 제목·원문 링크·날짜에서 뽑은 기간과 마감·지원서 주소(허용 목록)·한 줄 요약뿐이다.
  글 본문은 저장하지 않는다(피드의 요약문은 날짜와 신청서 주소를 찾는 데만 메모리에서 쓴다).
"""

import hashlib
import html
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree

from skku_notice import club_recruit
from skku_notice.deadline import KST, extract_deadline
from skku_notice.fetch import FetchError
from skku_notice.parse import ParseError

USER_AGENT = "skku-notice-platform/1.0 (+club blog RSS reader; one request per feed per day)"
MAX_FEEDS_PER_DAY = 30
MIN_GAP_SECONDS = 1.0
MAX_BYTES = 1_000_000
MAX_ITEMS = 15
TEXT_LIMIT = 600
STALE_DAYS = 45
NAVER_HOSTS = {"blog.naver.com", "m.blog.naver.com"}
NAVER_NON_IDS = {"postview.naver", "postlist.naver", "bloghome.naver", "prologue", "myblog.naver"}
APPLY_HOSTS = {"forms.gle", "forms.office.com", "form.naver.com", "tally.so"}
_NAVER_ID = re.compile(r"^[a-z0-9_-]{2,30}$", re.I)
_TISTORY_ID = re.compile(r"^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$", re.I)
_URL = re.compile(r"https?://[^\s<>\"')\]]+")
_PHONE = re.compile(r"0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}")
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_TAG = re.compile(r"<[^>]+>")
_RANGE = re.compile(r"(?<!\d)(\d{1,2})\s*[./월]\s*(\d{1,2})\s*일?\s*(?:\([월화수목금토일]\))?\s*[~∼～–-]")


@dataclass(frozen=True)
class Feed:
    url: str
    kind: str      # naver | tistory
    blog_id: str


@dataclass(frozen=True)
class Item:
    title: str
    link: str
    published: datetime | None
    text: str


def blog_feed(url: str) -> Feed | None:
    """동아리 링크가 네이버 블로그나 티스토리면 공식 RSS 주소를 돌려준다. 그 밖의 주소는 None."""
    try:
        parts = urlsplit((url or "").strip())
        parts.port  # noqa: B018 - 잘못된 포트는 ValueError
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if parts.scheme not in {"http", "https"} or parts.username or parts.password or parts.port is not None:
        return None
    if host in NAVER_HOSTS:
        segments = [s for s in parts.path.split("/") if s]
        blog_id = ""
        if segments and segments[0].lower() not in NAVER_NON_IDS:
            blog_id = segments[0]
        elif (ids := parse_qs(parts.query).get("blogId")):
            blog_id = ids[0]
        if _NAVER_ID.match(blog_id):
            return Feed(f"https://rss.blog.naver.com/{blog_id}.xml", "naver", blog_id.lower())
        return None
    if host.endswith(".tistory.com"):
        sub = host[: -len(".tistory.com")]
        if "." not in sub and sub != "www" and _TISTORY_ID.match(sub):
            return Feed(f"https://{sub}.tistory.com/rss", "tistory", sub.lower())
    return None


def _item_link(raw: str, feed: Feed) -> str | None:
    """글 링크가 그 블로그 안의 https 주소일 때만 쓴다(추적용 꼬리표는 뗀다)."""
    try:
        parts = urlsplit(raw.strip())
        parts.port  # noqa: B018
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or parts.username or parts.password or parts.port is not None:
        return None
    if feed.kind == "naver":
        segments = [s for s in parts.path.split("/") if s]
        if host not in NAVER_HOSTS or len(segments) < 2 or segments[0].lower() != feed.blog_id or not segments[1].isdigit():
            return None
        return f"https://blog.naver.com/{segments[0]}/{segments[1]}"
    if host != f"{feed.blog_id}.tistory.com" or not parts.path or parts.path == "/":
        return None
    return f"https://{host}{parts.path}"[:300]


def _strip(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _date(raw: str | None) -> datetime | None:
    raw = (raw or "").strip()
    if not raw:
        return None
    try:
        value = parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        try:
            value = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            return None
    return value.astimezone(KST) if value.tzinfo else value.replace(tzinfo=KST)


def _plain(raw: str | None) -> str:
    return " ".join(html.unescape(_TAG.sub(" ", raw or "")).split())[:TEXT_LIMIT]


def parse_feed(payload: bytes, feed: Feed) -> list[Item]:
    """RSS 2.0 또는 Atom을 표준 라이브러리로 읽는다. 외부 엔티티·DTD는 받지 않는다."""
    if len(payload) > MAX_BYTES:
        raise ParseError("피드가 너무 커요")
    if b"\x00" in payload or payload[:2] in (b"\xff\xfe", b"\xfe\xff"):
        raise ParseError("UTF-8이 아닌 피드는 읽지 않아요")
    if re.search(rb"<!\s*(?:DOCTYPE|ENTITY)", payload, re.I):
        raise ParseError("피드에 DTD가 있어 읽지 않아요")
    try:
        root = ElementTree.fromstring(payload)
    except ElementTree.ParseError as exc:
        raise ParseError(f"피드를 읽지 못했어요: {exc}") from exc
    entries = [e for e in root.iter() if _strip(e.tag) in {"item", "entry"}]
    if not entries and _strip(root.tag) not in {"rss", "feed", "rdf"}:
        raise ParseError("RSS·Atom 피드가 아니에요")
    items: list[Item] = []
    for entry in entries[:MAX_ITEMS]:
        fields: dict[str, str] = {}
        link = ""
        for child in entry:
            name = _strip(child.tag)
            if name == "link":
                href = child.attrib.get("href") or (child.text or "")
                if not link and child.attrib.get("rel", "alternate") == "alternate":
                    link = href
            elif name in {"title", "pubdate", "published", "updated", "date", "description", "summary", "content", "encoded"}:
                fields.setdefault(name, child.text or "")
        url = _item_link(link, feed)
        title = _clean(_plain(fields.get("title")))
        if not url or not title:
            continue
        stamp = _date(fields.get("pubdate") or fields.get("published") or fields.get("date") or fields.get("updated"))
        text = _plain(fields.get("description") or fields.get("summary") or fields.get("content") or fields.get("encoded"))
        items.append(Item(title[:300], url, stamp, text))
    return items


def _clean(text: str) -> str:
    return " ".join(_EMAIL.sub("", _PHONE.sub("", _URL.sub("", text))).split())


def allowed_apply_url(url: str) -> bool:
    """지원서 주소로 쓸 수 있는 https 주소인가(호스트를 정확히 비교한다)."""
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


def _summary(start: tuple[int, int] | None, close: datetime | None, always: bool, link: bool) -> str:
    parts = []
    if always:
        parts.append("상시 모집")
    elif close:
        first = f"{start[0]:02d}.{start[1]:02d}" if start else ""
        parts.append(f"모집 기간 {first}~{close.strftime('%m.%d')}" if first else f"모집 마감 {close.strftime('%m.%d')}")
    parts.append("지원 링크 있음" if link else "블로그에서 확인")
    return " · ".join(parts)


def build_row(item: Item, club: dict, now: datetime) -> dict | None:
    """모집 글이면 club_upsert_posts 형식의 행, 아니면 None. 본문은 담지 않는다."""
    posted = item.published or now
    context = f"{club.get('name', '')} 동아리 {item.text}"[: club_recruit.BODY_HEAD]
    if not club_recruit.is_club_recruitment(item.title, context):
        return None
    head = f"{item.title} {item.text}"
    close = extract_deadline(head, posted.date())
    always = bool(club_recruit._ALWAYS.search(head))
    if close and close < now - timedelta(days=1):
        return None
    if not close and not always and now - posted > timedelta(days=STALE_DAYS):
        return None
    span = _RANGE.search(item.text) or _RANGE.search(item.title)
    start = (int(span[1]), int(span[2])) if span else None
    link = apply_link(item.text)
    post_id = str(int(hashlib.sha1(item.link.encode()).hexdigest()[:15], 16))
    return {
        "origin": "blog", "origin_post_id": post_id, "article_no": post_id, "title": item.title[:300], "url": item.link,
        "posted_on": posted.date().isoformat(), "starts_on": posted.date().isoformat(),
        "deadline": close.isoformat() if close else None, "always_open": always,
        "club_id": club["id"],
        # 피드를 가진 동아리의 글로만 본다: 제목에 다른 동아리 이름이 있어도 다시 맞추지 않고, 분류도 그 동아리의 것을 쓴다.
        "category": club["kind"] if club.get("kind") in club_recruit.CATEGORIES and club["kind"] != "unknown"
        else club_recruit.classify_category(head[:200], None),
        "flagged": club_recruit.screen_flag(head) or club.get("flagged"),
        "apply_url": link or item.link,
        "body": _summary(start, close, always, link is not None),
    }


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch_feed(url: str, timeout: float = 15.0) -> bytes:
    """피드 한 건을 받는다. 같은 호스트로 가는 리디렉션 한 번만 따라가고, 크기는 1MB까지다."""
    opener = build_opener(_NoRedirect)
    current = url
    for _ in range(2):
        request = Request(current, headers={"User-Agent": USER_AGENT, "Accept": "application/rss+xml, application/atom+xml, application/xml"})
        try:
            with opener.open(request, timeout=timeout) as response:
                data = response.read(MAX_BYTES + 1)
        except HTTPError as exc:
            location = exc.headers.get("Location") if exc.code in {301, 302, 307, 308} else None
            if location and current == url:
                target = urlsplit(location)
                if (target.hostname or "").lower() == (urlsplit(url).hostname or "").lower() and target.scheme in {"http", "https"}:
                    current = target._replace(scheme="https").geturl()
                    continue
            raise FetchError(f"{url}: HTTP {exc.code}") from exc
        except (URLError, TimeoutError, OSError) as exc:
            raise FetchError(f"{url}: {type(exc).__name__}") from exc
        if len(data) > MAX_BYTES:
            raise FetchError(f"{url}: 응답이 너무 커요")
        return data
    raise FetchError(f"{url}: 리디렉션을 따르지 않아요")


def feed_targets(clubs: list[dict]) -> list[tuple[dict, Feed]]:
    seen, targets = set(), []
    for club in sorted(clubs, key=lambda c: c.get("id") or 0):
        # 운영진이 고른 블로그(op_links)를 학교 목록의 링크보다 먼저 본다.
        for link in [*(club.get("op_links") or []), *(club.get("links") or [])]:
            feed = blog_feed(link.get("url", "") if isinstance(link, dict) else "")
            if feed and feed.url not in seen:
                seen.add(feed.url)
                targets.append((club, feed))
                break
    return targets


def collect(fetch: Callable[[str], bytes], now: datetime, clubs: list[dict], config: dict | None = None,
            *, sleep: Callable[[float], None] = time.sleep) -> list[dict]:
    """오늘 차례인 피드(최대 30개)를 한 번씩 읽어 모집 글 행을 돌려준다. 모두 실패하면 FetchError."""
    config = config if isinstance(config, dict) else {}
    limit = max(1, min(int(config.get("max_feeds", MAX_FEEDS_PER_DAY)), MAX_FEEDS_PER_DAY))
    gap = max(MIN_GAP_SECONDS, float(config.get("gap_seconds", MIN_GAP_SECONDS)))
    targets = feed_targets(clubs)
    if len(targets) > limit:   # 30개씩 날마다 돌려 가며 모두 읽는다
        start = (now.astimezone(UTC).date().toordinal() * limit) % len(targets)
        targets = (targets[start:] + targets[:start])[:limit]
    rows: list[dict] = []
    failed, last = 0, None
    for club, feed in targets:
        if last is not None:
            sleep(max(0.0, gap - (time.monotonic() - last)))
        last = time.monotonic()
        try:
            items = parse_feed(fetch(feed.url), feed)
        except (FetchError, ParseError):
            failed += 1
            continue
        for item in items:
            row = build_row(item, club, now)
            if row:
                rows.append(row)
    if targets and failed == len(targets):
        raise FetchError("동아리 블로그 피드를 하나도 읽지 못했어요")
    return rows
