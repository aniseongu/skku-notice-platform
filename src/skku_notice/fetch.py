# 출처: https://github.com/tsungmnli/skku-notice-api/blob/main/app/crawler/fetch.py
"""Network access to public list pages, with bounded retries."""

import ipaddress
import logging
import re
import socket
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import yaml

from skku_notice import aibootcamp, med, pharm, school_gateway, school_rest, ssu, startup, tollgate

RETRY_STATUS = {429, 500, 502, 503, 504}
# 세로로 긴 채용 공고 그림(WEBP 1803x16383, 약 9MB)이 실제로 있어 상한을 12MiB로 둔다.
# 내려받는 동안 bytearray와 bytes 복사본이 함께 있어 최대 약 24MiB이고, 512MiB 한도에는 여유가 있다.
MAX_IMAGE_BYTES = 12 * 1024 * 1024


class ImageTooLarge(ValueError):
    """그림이 바이트 상한을 넘는다. 다시 받아도 같으므로 영구 실패다."""
SOURCES_PATH = Path("config/sources.yaml")
LOGGER = logging.getLogger(__name__)
# Exact public image hosts observed in collected internship notices; no wildcard CDN host matching.
EXTERNAL_IMAGE_HOSTS = frozenset({
    "daoift3qrrnil.cloudfront.net", "media-cdn.linkareer.com", "linkareer.com",
    "image.ninehire.com", "file2.jobkorea.co.kr", "psk.recruiter.co.kr", "i0.wp.com",
})


@dataclass(frozen=True)
class ImageData:
    data: bytes
    mime_type: str


class FetchError(RuntimeError):
    """A board page could not be fetched."""


class UnsafeURL(FetchError):
    """An untrusted notice URL was rejected before a request."""


# 외부 API가 거절(403)하거나 너무 잦다(429)고 답하면 다시 묻지 않는다.
BLOCKED_STATUS = {403, 429}


class BlockedError(FetchError):
    """출처가 요청을 거절했다. 다시 보내지 않고 쉰다(외부 API는 그날, 학교 호스트는 school_rest)."""

    def __init__(self, message: str, *, status: int | None = None):
        super().__init__(message)
        self.status = status


class RestingError(FetchError):
    """쉼 상태라 이번에는 요청하지 않았다."""


def _timeout(url: str, seconds: float) -> float | httpx.Timeout:
    """학교 호스트는 연결만 짧게 기다린다(연결이 안 되면 오래 기다려도 안 된다)."""
    if not school_rest.guarded(url):
        return seconds
    return httpx.Timeout(seconds, connect=min(school_rest.CONNECT_TIMEOUT, seconds))


def _check_rest(url: str) -> None:
    if school_rest.resting(url):
        raise RestingError(f"{urlsplit(url).hostname}: 쉬는 중이라 요청하지 않아요")


def _source_hosts() -> set[str]:
    settings = yaml.safe_load(SOURCES_PATH.read_text(encoding="utf-8"))
    return {urlsplit(source["url"]).hostname.lower() for source in settings["sources"]}


def _resolve_addresses(host: str) -> set[str]:
    return {entry[4][0] for entry in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)}


def _external_source_hosts() -> set[str]:
    settings = yaml.safe_load(SOURCES_PATH.read_text(encoding="utf-8"))
    return {urlsplit(source["url"]).hostname.lower() for source in settings["sources"]
            if source.get("external")}


def _validate_notice_url(
    url: str, *, allowed_hosts: set[str] | None = None, https_only: bool = False, list_page: bool = False,
) -> None:
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        safe_label = f"{parsed.scheme}://{host}" if host else "invalid URL"
        if list_page and not (aibootcamp.is_list(parsed) or pharm.is_list(parsed)
                              or med.is_list(parsed) or tollgate.is_list(parsed) or startup.is_list(url)
                              or ssu.is_list(url)):
            raise UnsafeURL(safe_label)
        if med.HOST in url.lower() and re.search(r"[\x00-\x20\x7f]", url):
            raise UnsafeURL(safe_label)
        if not list_page and med.HOST in parsed.netloc.lower():
            permitted = med.is_image(parsed) if https_only else med.article_no(parsed)
            if not permitted:
                raise UnsafeURL(safe_label)
        if pharm.HOST in url.lower() and (url != url.strip() or re.search(r"[\x00-\x20\x7f]", url)):
            raise UnsafeURL(safe_label)
        if not list_page and pharm.HOST in parsed.netloc.lower():
            permitted = pharm.is_image(parsed) if https_only else pharm.article_no(parsed)
            if not permitted:
                raise UnsafeURL(safe_label)
        if not list_page and startup.related(parsed):
            permitted = startup.is_image(url) if https_only else startup.article_no(url)
            if not permitted:
                raise UnsafeURL(safe_label)
        # 그림(https_only)은 다른 학교 게시판과 같은 *.skku.edu 규칙을 따른다. 본문 요청은 글 주소만 받는다.
        if not list_page and not https_only and host == ssu.HOST and not ssu.article_no(url):
            raise UnsafeURL(safe_label)
        if not list_page and host == aibootcamp.HOST:
            permitted = aibootcamp.is_image(parsed) if https_only else aibootcamp.article_no(parsed)
            if not permitted:
                raise UnsafeURL(safe_label)
        if (
            parsed.scheme not in ({"https"} if https_only else {"http", "https"})
            or not host
            or parsed.username is not None
            or parsed.password is not None
            or parsed.port is not None and parsed.port not in ({443} if https_only else {80, 443})
            or not (host in (allowed_hosts if allowed_hosts is not None else _source_hosts())
                    or host.endswith(".skku.edu"))
        ):
            raise UnsafeURL(safe_label)
        addresses = _resolve_addresses(host)
        if not addresses or any(
            not ipaddress.ip_address(address).is_global
            or ipaddress.ip_address(address).is_multicast
            or ipaddress.ip_address(address).is_reserved
            for address in addresses
        ):
            raise UnsafeURL(safe_label)
    except (OSError, ValueError, yaml.YAMLError) as exc:
        LOGGER.warning("공지 주소 거부: %s", safe_label if "safe_label" in locals() else "invalid URL")
        raise UnsafeURL("unsafe notice URL") from exc
    except UnsafeURL:
        LOGGER.warning("공지 주소 거부: %s", safe_label)
        raise


def _auth_hosts() -> set[str]:
    """sources.yaml에서 `auth: skku-login`으로 표시한 게시판의 호스트(학교 로그인이 필요한 곳)."""
    try:
        settings = yaml.safe_load(SOURCES_PATH.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return set()
    return {urlsplit(source["url"]).hostname.lower() for source in settings["sources"]
            if source.get("auth") == "skku-login"}


def _login_session_for(url: str):
    """로그인이 필요한 게시판 주소면 한 번 실행 동안 같은 로그인 세션을 돌려주고, 아니면 None."""
    host = (urlsplit(url).hostname or "").lower()
    if host not in _auth_hosts():
        return None
    from skku_notice import skku_login  # 순환 가져오기를 피하려고 함수 안에서 가져온다
    return skku_login.shared_session()


LIST_ATTEMPTS = 4  # 학교 서버의 일시 지연으로 수집이 실패 처리되지 않게 목록만 한 번 더 시도한다.


def fetch_list(url: str, user_agent: str, timeout_seconds: float, *, strict: bool = False,
               board: bool = True) -> str:
    """strict: 허용 목록 주소만 검사하고 리디렉션을 따르지 않는다(그누보드, 현장실습지원센터).
    board: 등록 게시판의 목록이면 403에도 그 호스트를 쉰다. 창구의 전역 상태도 이 요청만 움직인다."""
    with school_gateway.board_list(board):
        return _fetch_list(url, user_agent, timeout_seconds, strict=strict, board=board)


def _fetch_list(url: str, user_agent: str, timeout_seconds: float, *, strict: bool, board: bool) -> str:
    strict = (strict or (urlsplit(url).hostname or "").lower() == pharm.HOST
              or "skkumed.ac.kr" in url.lower() or startup.related(urlsplit(url))
              or ssu.is_origin(urlsplit(url)))
    session = _login_session_for(url)
    if session is not None:
        try:
            return session.get(url)
        except BlockedError as exc:
            if board and exc.status == 403:
                school_rest.note_list_forbidden(url)
            elif board and exc.status == 503:
                school_rest.note_list_unavailable(url)
            raise
        except FetchError as exc:
            # 로그인 서버가 아니라 게시판 자체에 연결이 안 된 경우만 센다.
            cause = exc.__cause__
            if (board and isinstance(cause, httpx.ConnectTimeout)
                    and cause.request.url.host == urlsplit(url).hostname):
                school_rest.note_connect_timeout(url)
            raise
    if strict:
        _validate_notice_url(url, list_page=True)
    _check_rest(url)
    headers = {"User-Agent": user_agent, "Accept-Language": "ko"}
    connect_failures = 0
    with httpx.Client(headers=headers, timeout=_timeout(url, timeout_seconds),
                      follow_redirects=not strict, **school_gateway.client_options(url)) as client:
        for attempt in range(LIST_ATTEMPTS):
            try:
                response = client.get(url)
            except httpx.TransportError as exc:
                error = exc
                if isinstance(exc, (httpx.ConnectTimeout, httpx.ConnectError)) and school_rest.guarded(url):
                    connect_failures += 1
                    # 학교 서버에 연결 자체가 안 되면 두 번만 해 본다(창구는 안에서 세 번 해 본다).
                    if connect_failures == (1 if school_gateway.usable(url) else 2):
                        break
            else:
                refused = school_rest.note_status(
                    url, response.status_code, response.headers.get("Retry-After"))
                if board and response.status_code == 403:
                    refused = school_rest.note_list_forbidden(url)
                elif board and response.status_code == 503:
                    refused = school_rest.note_list_unavailable(url) or refused
                    # Lambda가 이미 재시도를 마친 거절은 같은 목록에서 반복하지 않는다.
                    refused = refused or bool(response.extensions.get("school_blocked"))
                if refused:
                    raise BlockedError(f"{url}: HTTP {response.status_code}")
                if response.status_code == 200:
                    response.encoding = "cp949" if med.is_origin(urlsplit(url)) else "utf-8"
                    return response.text
                if response.status_code not in RETRY_STATUS:
                    raise FetchError(f"{url}: HTTP {response.status_code}")
                error = FetchError(f"{url}: HTTP {response.status_code}")
            if attempt < LIST_ATTEMPTS - 1:
                time.sleep(2**attempt)
    if board and isinstance(error, httpx.ConnectTimeout):
        school_rest.note_connect_timeout(url)
    raise FetchError(f"{url}: failed after {attempt + 1} attempts ({error})") from error


def fetch_detail(url: str, user_agent: str, timeout_seconds: float) -> str:
    _validate_notice_url(url)
    session = _login_session_for(url)
    if session is not None:
        return session.get(url)
    headers = {"User-Agent": user_agent, "Accept-Language": "ko"}
    _check_rest(url)
    refused = False
    try:
        options = school_gateway.client_options(url)
        if options:
            with httpx.Client(**options) as client:
                response = client.get(url, headers=headers, timeout=_timeout(url, timeout_seconds),
                                      follow_redirects=False)
        else:
            response = httpx.get(url, headers=headers, timeout=_timeout(url, timeout_seconds),
                                 follow_redirects=False)
        refused = school_rest.note_status(url, response.status_code, response.headers.get("Retry-After"))
        response.raise_for_status()
    except httpx.HTTPError as exc:
        raise (BlockedError if refused else FetchError)("detail fetch failed") from exc
    response.encoding = "cp949" if med.is_origin(urlsplit(url)) else "utf-8"
    return response.text


# 학교 포털 첨부 다운로드는 그림 파일도 Content-Type을 application/x-msdownload로 준다(2026-12-06 확인).
# 이 경로에서만 내용의 앞 글자(매직 바이트)가 그림일 때 받는다.
PORTAL_DOWNLOAD_PATH = "/support/fileupload/downloadFile.do"
PORTAL_DOWNLOAD_TYPES = ("application/x-msdownload", "application/octet-stream")


def _sniff_image_type(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return None


def _read_image_response(response: httpx.Response, url: str, *, raise_too_large: bool = False,
                         failure: list[str] | None = None) -> ImageData | None:
    """일반 요청과 로그인 요청에 같은 그림 검사·크기 제한을 적용한다."""
    def fail(kind: str) -> None:
        if failure is not None:
            failure.append(kind)
        return None

    parsed = urlsplit(url)
    portal_download = ((parsed.hostname or "").endswith(".skku.edu")
                       and parsed.path == PORTAL_DOWNLOAD_PATH)
    response.raise_for_status()
    # iter_bytes()의 압축 해제 전에 거절해야 압축 폭탄이 크기 상한을 우회하지 못한다.
    encoding = (response.headers.get("Content-Encoding") or "").strip().lower()
    if encoding not in ("", "identity"):
        return fail("content-encoding")
    mime_type = response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
    if not mime_type.startswith("image/") and not (
        portal_download and mime_type in PORTAL_DOWNLOAD_TYPES
    ):
        return fail("not-image")
    size = response.headers.get("Content-Length")
    if size is not None and int(size) > MAX_IMAGE_BYTES:
        if raise_too_large:
            raise ImageTooLarge("content-length")
        return fail("too-large")
    data = bytearray()
    for chunk in response.iter_bytes():
        data.extend(chunk)
        if len(data) > MAX_IMAGE_BYTES:
            if raise_too_large:
                raise ImageTooLarge("body")
            return fail("too-large")
    if not mime_type.startswith("image/"):
        sniffed = _sniff_image_type(bytes(data[:16]))
        if sniffed is None:
            return fail("not-image")
        mime_type = sniffed
    return ImageData(bytes(data), mime_type)


def fetch_image(url: str, user_agent: str, *, allow_external: bool = False,
                raise_too_large: bool = False, failure: list[str] | None = None) -> ImageData | None:
    """그림을 받는다. 실패하면 None이고, failure 목록에 이유 종류 한 단어(주소·비밀 없음)를 더한다."""
    def fail(kind: str) -> None:
        if failure is not None:
            failure.append(kind)
        return None

    try:
        hosts = _source_hosts() - _external_source_hosts()
        if startup.is_image(url):
            hosts.add(startup.IMAGE_HOST)
        if allow_external:
            hosts.update(EXTERNAL_IMAGE_HOSTS)
        _validate_notice_url(url, allowed_hosts=hosts, https_only=True)
        session = _login_session_for(url)
        if session is not None:
            return session.get_bytes(url, raise_too_large=raise_too_large, failure=failure)
        _check_rest(url)
        with httpx.Client(headers={"User-Agent": user_agent, "Accept-Encoding": "identity"}, timeout=10,
                          follow_redirects=False, **school_gateway.client_options(url)) as client:
            with client.stream("GET", url) as response:
                school_rest.note_status(url, response.status_code, response.headers.get("Retry-After"))
                return _read_image_response(response, url, raise_too_large=raise_too_large, failure=failure)
    except ImageTooLarge:
        raise
    except httpx.HTTPStatusError as exc:
        return fail(f"http-{exc.response.status_code}")
    except httpx.TimeoutException:
        return fail("timeout")
    except school_gateway.TooLarge:
        return fail("gateway-too-large")
    except UnsafeURL:
        return fail("unsafe-url")
    except RestingError:
        return fail("resting")
    except FetchError:
        return fail("network")
    except httpx.HTTPError:
        return fail("network")
    except (ValueError, OSError, yaml.YAMLError):
        return fail("error")


def fetch_images(
    urls: list[str], user_agent: str, limit: int, *, allow_external: bool = False,
) -> list[ImageData]:
    images = []
    previous_request: float | None = None
    for url in urls[:min(3, max(0, limit))]:
        if previous_request is not None:
            time.sleep(max(0, 1 - (time.monotonic() - previous_request)))
        previous_request = time.monotonic()
        image = fetch_image(url, user_agent, allow_external=allow_external)
        if image is not None:
            images.append(image)
    return images


# 외부 인턴 공고 API(D-026). 학교 주소가 아니라서 이 호스트만 따로 허용한다.
EXTERNAL_API_HOSTS = frozenset({"api.linkareer.com"})


def _check_external_api_url(url: str) -> str:
    """외부 API 주소 검사(https, 허용 호스트, 443, 공인 IP만). 호스트 이름을 돌려준다."""
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in EXTERNAL_API_HOSTS or parsed.port not in (None, 443):
        raise UnsafeURL(f"https://{host}")
    try:
        addresses = _resolve_addresses(host)
    except OSError as exc:
        raise FetchError(f"{host}: 주소를 찾지 못했어요") from exc
    if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
        raise UnsafeURL(f"https://{host}")
    return host


def fetch_json_post(url: str, body: dict, user_agent: str, timeout_seconds: float,
                    headers: dict[str, str] | None = None) -> dict:
    host = _check_external_api_url(url)
    request_headers = {"User-Agent": user_agent, **(headers or {})}
    with httpx.Client(headers=request_headers, timeout=timeout_seconds, follow_redirects=False) as client:
        for attempt in range(3):
            try:
                response = client.post(url, json=body)
            except httpx.TransportError as exc:
                error: Exception = exc
            else:
                if response.status_code == 200:
                    try:
                        return response.json()
                    except ValueError as exc:
                        raise FetchError(f"{host}: invalid JSON") from exc
                if response.status_code in BLOCKED_STATUS:
                    raise BlockedError(f"{host}: HTTP {response.status_code}")
                if response.status_code not in RETRY_STATUS:
                    raise FetchError(f"{host}: HTTP {response.status_code}")
                error = FetchError(f"{host}: HTTP {response.status_code}")
            if attempt < 2:
                time.sleep(2**attempt)
    raise FetchError(f"{host}: failed after 3 attempts ({error})") from error
