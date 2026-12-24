# 출처: https://github.com/tsungmnli/skku-notice-api/blob/main/app/crawler/fetch.py
"""Network access to public list pages, with bounded retries."""

import ipaddress
import json
import logging
import re
import socket
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import yaml

from skku_notice import aibootcamp, med, pharm, ssu, startup, tollgate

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


def fetch_list(url: str, user_agent: str, timeout_seconds: float, *, strict: bool = False) -> str:
    """strict: 허용 목록 주소만 검사하고 리디렉션을 따르지 않는다(그누보드, 현장실습지원센터)."""
    strict = (strict or (urlsplit(url).hostname or "").lower() == pharm.HOST
              or "skkumed.ac.kr" in url.lower() or startup.related(urlsplit(url))
              or ssu.is_origin(urlsplit(url)))
    session = _login_session_for(url)
    if session is not None:
        return session.get(url)
    if strict:
        _validate_notice_url(url, list_page=True)
    headers = {"User-Agent": user_agent, "Accept-Language": "ko"}
    with httpx.Client(headers=headers, timeout=timeout_seconds, follow_redirects=not strict) as client:
        for attempt in range(LIST_ATTEMPTS):
            try:
                response = client.get(url)
            except httpx.TransportError as exc:
                error = exc
            else:
                if response.status_code == 200:
                    response.encoding = "cp949" if med.is_origin(urlsplit(url)) else "utf-8"
                    return response.text
                if response.status_code not in RETRY_STATUS:
                    raise FetchError(f"{url}: HTTP {response.status_code}")
                error = FetchError(f"{url}: HTTP {response.status_code}")
            if attempt < LIST_ATTEMPTS - 1:
                time.sleep(2**attempt)
    raise FetchError(f"{url}: failed after {LIST_ATTEMPTS} attempts ({error})") from error


def fetch_detail(url: str, user_agent: str, timeout_seconds: float) -> str:
    _validate_notice_url(url)
    session = _login_session_for(url)
    if session is not None:
        return session.get(url)
    headers = {"User-Agent": user_agent, "Accept-Language": "ko"}
    try:
        response = httpx.get(url, headers=headers, timeout=timeout_seconds, follow_redirects=False)
        response.raise_for_status()
    except httpx.HTTPError as exc:
        raise FetchError("detail fetch failed") from exc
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
        with httpx.Client(headers={"User-Agent": user_agent, "Accept-Encoding": "identity"}, timeout=10,
                          follow_redirects=False) as client:
            with client.stream("GET", url) as response:
                return _read_image_response(response, url, raise_too_large=raise_too_large, failure=failure)
    except ImageTooLarge:
        raise
    except httpx.HTTPStatusError as exc:
        return fail(f"http-{exc.response.status_code}")
    except httpx.TimeoutException:
        return fail("timeout")
    except UnsafeURL:
        return fail("unsafe-url")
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


# 외부 인턴 공고 API(D-026). 학교 주소가 아니라서 이 둘만 따로 허용한다.
EXTERNAL_API_HOSTS = frozenset({"api.linkareer.com", "jasoseol.com"})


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
                if response.status_code not in RETRY_STATUS:
                    raise FetchError(f"{host}: HTTP {response.status_code}")
                error = FetchError(f"{host}: HTTP {response.status_code}")
            if attempt < 2:
                time.sleep(2**attempt)
    raise FetchError(f"{host}: failed after 3 attempts ({error})") from error


# ── 표준 라이브러리(urllib) 전송: GitHub Actions의 자소설 중계 전용 ──
# 2026-12-01 임시 저장소 실험(2회 x 6변형): Actions 실행기에서 자소설닷컴은 httpx로는 헤더와 상관없이
# Cloudflare 403, urllib.request로는 우리 UA만 보내도 200이었다. 그래서 중계 쪽 요청만 urllib을 쓴다.
STDLIB_MAX_BYTES = 8 * 1024 * 1024
STDLIB_ATTEMPTS = 3


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # 리디렉션을 따라가지 않는다(3xx는 HTTPError로 올라온다).


def _stdlib_open(request: urllib.request.Request, timeout: float) -> tuple[int, bytes]:
    """(상태 코드, 본문 최대 STDLIB_MAX_BYTES+1바이트). 시험에서 바꿔 끼운다."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read(STDLIB_MAX_BYTES + 1)
    except urllib.error.HTTPError as exc:
        with exc:
            return exc.code, b""


def _stdlib_request(request: urllib.request.Request, host: str, timeout_seconds: float) -> bytes:
    error: Exception | None = None
    for attempt in range(STDLIB_ATTEMPTS):
        try:
            status, data = _stdlib_open(request, timeout_seconds)
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as exc:
            error = exc
        else:
            if status == 200:
                if len(data) > STDLIB_MAX_BYTES:
                    raise FetchError(f"{host}: response too large")
                return data
            if status not in RETRY_STATUS:
                raise FetchError(f"{host}: HTTP {status}")
            error = FetchError(f"{host}: HTTP {status}")
        if attempt < STDLIB_ATTEMPTS - 1:
            time.sleep(2**attempt)
    raise FetchError(f"{host}: failed after {STDLIB_ATTEMPTS} attempts ({type(error).__name__})") from error


def fetch_json_post_stdlib(url: str, body: dict, user_agent: str, timeout_seconds: float,
                           headers: dict[str, str] | None = None) -> dict:
    host = _check_external_api_url(url)
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"User-Agent": user_agent, "Content-Type": "application/json", **(headers or {})},
        method="POST",
    )
    data = _stdlib_request(request, host, timeout_seconds)
    try:
        return json.loads(data.decode("utf-8"))
    except ValueError as exc:
        raise FetchError(f"{host}: invalid JSON") from exc


def fetch_detail_stdlib(url: str, user_agent: str, timeout_seconds: float) -> str:
    _validate_notice_url(url)
    request = urllib.request.Request(
        url, headers={"User-Agent": user_agent, "Accept-Language": "ko"}, method="GET"
    )
    host = (urlsplit(url).hostname or "").lower()
    encoding = "cp949" if med.is_origin(urlsplit(url)) else "utf-8"
    return _stdlib_request(request, host, timeout_seconds).decode(encoding, errors="replace")
