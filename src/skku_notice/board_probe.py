"""Bounded probing of user-submitted public SKKU CMS boards.

This module does not register sources.  It validates a candidate for a separate
registration step and pins each HTTPS connection to a public resolved address.
"""

import http.client
import ipaddress
import re
import socket
import ssl
import time
from dataclasses import dataclass
from urllib.parse import parse_qs, urljoin, urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

from selectolax.lexbor import LexborHTMLParser

from skku_notice import school_gateway, school_rest
from skku_notice.fetch import _check_rest
from skku_notice.model import Notice
from skku_notice.parse import ParseError, parse_detail, parse_list

MAX_BODY = 2 * 1024 * 1024
AGENT = "SKKUNoticePlatform"
HOME_PAGES = {"index.do", "main.do"}


class BoardProbeError(ValueError):
    """A candidate could not be verified safely."""

    def __init__(self, message: str, *, http_status: int | None = None):
        super().__init__(message)
        self.http_status = http_status


@dataclass(frozen=True)
class Candidate:
    url: str
    host: str
    path: str


def validate_candidate(url: str) -> Candidate:
    try:
        parsed = urlsplit(url.strip())
        host = parsed.hostname or ""
        path = parsed.path
        if (
            len(url) > 400 or parsed.scheme != "https" or parsed.username is not None
            or parsed.password is not None or parsed.port not in (None, 443)
            or not (host == "skku.edu" or host.endswith(".skku.edu"))
            or not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)*", host)
            or not re.fullmatch(r"/[A-Za-z0-9_./-]+\.do", path)
            or "//" in path or any(part in {".", ".."} for part in path.split("/"))
            or parsed.query or parsed.fragment
        ):
            raise BoardProbeError("unsupported address")
        return Candidate(urlunsplit(("https", host, path, "", "")), host, path)
    except ValueError as exc:
        raise BoardProbeError("unsupported address") from exc


def _public_addresses(host: str) -> list[str]:
    try:
        addresses = sorted({entry[4][0] for entry in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)})
        if not addresses or any(
            not ipaddress.ip_address(ip).is_global or ipaddress.ip_address(ip).is_multicast
            or ipaddress.ip_address(ip).is_reserved for ip in addresses
        ):
            raise BoardProbeError("address is not public")
        return addresses
    except (OSError, ValueError) as exc:
        raise BoardProbeError("address lookup failed") from exc


def _get_bytes(host: str, target: str, *, limit: int = MAX_BODY, image: bool = False) -> bytes:
    """Connect directly to a vetted IP while verifying the hostname's TLS certificate."""
    url = f"https://{host}{target}"
    _check_rest(url)
    address = _public_addresses(host)[0]
    if school_gateway.requires_gateway(url) or (
            school_gateway.usable(url) and school_gateway.skip_direct(url)):
        return _via_gateway(url, limit=limit, image=image)
    try:
        try:
            raw = socket.create_connection((address, 443), timeout=10)
        except OSError:
            if not school_gateway.usable(url):
                raise
            school_gateway.note_direct_failure(url)
            return _via_gateway(url, limit=limit, image=image)
        school_gateway.note_direct_success(url)
        with raw:
            with ssl.create_default_context().wrap_socket(raw, server_hostname=host) as conn:
                conn.settimeout(10)
                conn.sendall(f"GET {target} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: {AGENT}\r\n"
                             "Accept: text/html,text/plain\r\nAccept-Encoding: identity\r\n"
                             "Connection: close\r\n\r\n".encode("ascii"))
                response = http.client.HTTPResponse(conn)
                response.begin()
                return _checked_body(url, response.status, response.getheader, response.read,
                                     limit=limit, image=image)
    except (OSError, ssl.SSLError, http.client.HTTPException, UnicodeError) as exc:
        raise BoardProbeError("page unavailable") from exc


def _checked_body(url: str, status: int, header, read, *, limit: int, image: bool) -> bytes:
    school_rest.note_status(url, status, header("Retry-After"))
    if status != 200:
        raise BoardProbeError("page unavailable", http_status=status)
    if image and not (header("Content-Type") or "").lower().startswith("image/"):
        raise BoardProbeError("not an image")
    body = read(limit + 1)
    if len(body) > limit:
        raise BoardProbeError("page too large")
    return body


def _via_gateway(url: str, *, limit: int, image: bool) -> bytes:
    try:
        response = school_gateway.call("GET", url, {"user-agent": AGENT, "accept": "text/html,text/plain"})
    except school_gateway.TooLarge as exc:
        raise BoardProbeError("page too large") from exc
    if response is None:
        raise BoardProbeError("page unavailable")
    data = response.read()
    return _checked_body(url, response.status_code, response.headers.get, lambda size: data[:size],
                         limit=limit, image=image)


def _get(host: str, target: str, *, limit: int = MAX_BODY) -> str:
    return _get_bytes(host, target, limit=limit).decode("utf-8", errors="replace")


def _robots_allows(content: str, url: str) -> bool:
    # Python's parser does not implement wildcard / end-anchor path rules.
    # Fail closed for unsupported policies rather than misreading a disallow.
    has_agent = False
    for raw in content.splitlines():
        line = raw.split("#", 1)[0].strip()
        key, separator, value = line.partition(":")
        if not separator:
            continue
        key, value = key.strip().lower(), value.strip()
        if key == "user-agent" and value:
            has_agent = True
        if key in {"allow", "disallow"} and ("*" in value or "$" in value):
            return False
    if not has_agent:
        return False
    parser = RobotFileParser()
    parser.parse(content.splitlines())
    return parser.can_fetch(AGENT, url)


def fetch_shared_image(url: str) -> bytes:
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        if (len(url) > 2048 or parsed.scheme != "https" or parsed.username is not None
                or parsed.password is not None or parsed.port not in (None, 443) or parsed.fragment
                or not (host == "skku.edu" or host.endswith(".skku.edu"))
                or not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)*", host)):
            raise BoardProbeError("unsupported image address")
        target = parsed.path or "/"
        target += f"?{parsed.query}" if parsed.query else ""
        robots = _get(host, "/robots.txt", limit=128 * 1024)
        if not _robots_allows(robots, url):
            raise BoardProbeError("collection not allowed")
        time.sleep(1.5)
        return _get_bytes(host, target, limit=5 * 1024 * 1024, image=True)
    except ValueError as exc:
        raise BoardProbeError("unsupported image address") from exc


def fetch_shared_page(board_url: str, page_url: str) -> str:
    """Recheck policy and pin every request, including later scheduled fetches."""
    board = validate_candidate(board_url)
    page = urlsplit(page_url)
    try:
        if (page.scheme != "https" or page.hostname != board.host or page.path != board.path
                or page.username is not None or page.password is not None
                or page.port not in (None, 443) or page.fragment):
            raise BoardProbeError("unsupported detail address")
    except ValueError as exc:
        raise BoardProbeError("unsupported detail address") from exc
    if page.query:
        query = parse_qs(page.query, strict_parsing=True)
        if set(query) == {"mode", "articleNo"}:
            valid = (len(query["articleNo"]) == 1 and query["articleNo"][0].isascii()
                     and query["articleNo"][0].isdigit())
        elif set(query) == {"mode", "viewBoardId", "itemId"}:
            valid = (len(query["viewBoardId"]) == 1 and query["viewBoardId"][0].isascii()
                     and query["viewBoardId"][0].isdigit() and len(query["itemId"]) == 1
                     and re.fullmatch(r"[0-9A-F]{32}[A-Z0-9]{6}", query["itemId"][0]))
        else:
            valid = False
        if not valid or query.get("mode") != ["view"]:
            raise BoardProbeError("unsupported detail address")
    try:
        robots = _get(board.host, "/robots.txt", limit=128 * 1024)
    except BoardProbeError as exc:
        # A failed policy lookup says nothing about an individual notice.
        raise BoardProbeError("robots unavailable") from exc
    if not _robots_allows(robots, page_url):
        raise BoardProbeError("collection not allowed")
    time.sleep(1.5)
    return _get(board.host, page.path + (f"?{page.query}" if page.query else ""))


def _find_notice_board(candidate: Candidate, html: str) -> Candidate | None:
    section = candidate.path.split("/", 2)[1]
    best = None
    best_rank = (False, False)
    for link in LexborHTMLParser(html).css("a[href]"):
        label = " ".join(link.text().split())
        href = (link.attributes["href"] or "").strip()
        if "공지" not in label or not href or "?" in href or "#" in href:
            continue
        try:
            address = urlsplit(href)
            if address.scheme and (address.scheme != "https" or not address.netloc):
                continue
            linked = validate_candidate(urljoin(candidate.url, href))
        except ValueError:
            continue
        if linked.host != candidate.host or linked.path.split("/", 2)[1] != section or linked == candidate:
            continue
        rank = (label == "공지사항", "notice" in linked.path.lower())
        if best is None or rank > best_rank:
            best, best_rank = linked, rank
    return best


def probe_board(url: str) -> tuple[Candidate, list[Notice]]:
    candidate = validate_candidate(url)
    robots = _get(candidate.host, "/robots.txt", limit=128 * 1024)
    if not _robots_allows(robots, candidate.url):
        raise BoardProbeError("collection not allowed")
    try:
        time.sleep(1.5)
        html = _get(candidate.host, candidate.path)
        parse_error = None
        try:
            notices = parse_list(html, "candidate", candidate.url)
        except ParseError as exc:
            parse_error = exc
            notices = []
        # 학과 홈 주소(index.do 등)를 넣었을 때만 그 페이지의 공지 링크를 한 번 따라간다.
        # 비어 있는 진짜 게시판에서 따라가면 요청과 다른 게시판이 공용으로 등록될 수 있다(교차 리뷰 지적).
        linked = (_find_notice_board(candidate, html)
                  if not notices and candidate.path.rsplit("/", 1)[-1] in HOME_PAGES else None)
        if linked is not None:
            if not _robots_allows(robots, linked.url):
                raise BoardProbeError("collection not allowed")
            candidate = linked
            time.sleep(1.5)
            notices = parse_list(_get(candidate.host, candidate.path), "candidate", candidate.url)
        elif parse_error is not None:
            raise parse_error
        if not notices or len(notices) > 100:
            raise BoardProbeError("empty board")
        detail = notices[0].url
        detail_url = urlsplit(detail)
        if detail_url.hostname != candidate.host or detail_url.scheme != "https":
            raise BoardProbeError("unsupported detail address")
        if not _robots_allows(robots, detail):
            raise BoardProbeError("collection not allowed")
        target = detail_url.path + (f"?{detail_url.query}" if detail_url.query else "")
        time.sleep(1.5)
        parsed_detail = parse_detail(_get(candidate.host, target), detail)
        if not parsed_detail.body_text and not parsed_detail.images and not parsed_detail.attachments:
            raise BoardProbeError("empty notice")
    except ParseError as exc:
        raise BoardProbeError("unsupported board") from exc
    return candidate, notices
