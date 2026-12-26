# ruff: noqa: E501  (한국어 설명과 오류 문구)
"""학교 로그인이 필요한 게시판을 서버가 읽도록 로그인 세션을 만든다(사용자 결정 2026-12-13).

아이디·비밀번호는 환경 변수(SKKU_ID, SKKU_PW)에서만 읽는다. 로그, 오류 문구, 파일에 남기지 않는다.
학교 로그인 화면(login.skku.edu)이 쓰는 방식과 같다: 보호된 주소로 가면 login.skku.edu로 넘어가고,
loginAction에 JSON을 보내면(비밀번호는 base64, 전송 구간은 TLS) 돌아갈 주소가 오고, 그 주소가 사이트 쿠키를 심는다.
로그인 실패는 한 번만 시도하고 쉼 구간(BACKOFF_SECONDS) 동안 다시 시도하지 않는다(10분 입력 제한과 계정 잠금 방지).
"""

import base64
import fcntl
import json
import logging
import os
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from skku_notice import school_gateway, school_rest
from skku_notice.fetch import (
    BlockedError,
    FetchError,
    ImageData,
    ImageTooLarge,
    UnsafeURL,
    _check_rest,
    _read_image_response,
    _validate_notice_url,
)

LOGGER = logging.getLogger(__name__)
LOGIN_HOST = "login.skku.edu"
BACKOFF_SECONDS = 3 * 60 * 60
STATE_PATH = Path(os.environ.get("SKKU_LOGIN_STATE", "/var/lib/skku-notice/skku-login-state.json"))
_failed_in_process = False
_login_attempted: set[str] = set()


def reset() -> None:
    global _failed_in_process
    _failed_in_process = False
    _login_attempted.clear()


def _backoff_until() -> float:
    try:
        return float(json.loads(STATE_PATH.read_text(encoding="utf-8")).get("until", 0))
    except (OSError, ValueError):
        return 0.0


def _set_backoff() -> bool:
    """쉼 표지를 원자적으로 쓴다. 쓰지 못하면 False(그 경우 로그인을 아예 시도하지 않는다)."""
    try:
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = STATE_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps({"until": time.time() + BACKOFF_SECONDS}), encoding="utf-8")
        tmp.replace(STATE_PATH)
        return True
    except OSError:
        LOGGER.warning("학교 로그인 쉼 상태를 저장하지 못했어요")
        return False


def _clear_backoff() -> None:
    try:
        STATE_PATH.unlink(missing_ok=True)
    except OSError:
        LOGGER.warning("학교 로그인 쉼 상태를 지우지 못했어요")


def _school_host(url: str) -> bool:
    """학교 주소인지 확인한다. 이름이 .skku.edu여도 사설·내부 IP로 풀리면 거절한다(SSRF 방지, 요청마다 확인)."""
    parsed = urlsplit(url)
    if not (parsed.scheme == "https" and parsed.hostname and parsed.hostname.endswith(".skku.edu")
            and parsed.username is None and parsed.password is None):
        return False
    try:
        _validate_notice_url(url, https_only=True)
    except UnsafeURL:
        return False
    return True


class Session:
    """한 번 실행 동안 쓰는 로그인 세션. 첫 요청에서만 로그인한다."""

    def __init__(self, *, transport: httpx.BaseTransport | None = None, user_agent: str = "skku-notice-platform/0.1",
                 timeout: float = 20.0) -> None:
        self._pending_clear = False
        self._client = httpx.Client(headers={"User-Agent": user_agent, "Accept-Language": "ko"}, timeout=httpx.Timeout(timeout, connect=school_rest.CONNECT_TIMEOUT),
                                    follow_redirects=False,
                                    transport=transport or school_gateway.session_transport())

    def close(self) -> None:
        self._client.close()

    def get(self, url: str) -> str:
        if not _school_host(url):
            raise FetchError("로그인 게시판 주소가 학교 주소가 아니에요")
        if not os.environ.get("SKKU_ID") or not os.environ.get("SKKU_PW"):
            raise FetchError("학교 로그인 정보가 서버에 없어요")
        for _ in range(2):
            response = self._follow(url)
            if urlsplit(str(response.url)).hostname != LOGIN_HOST:
                if response.status_code != 200:
                    message = f"{urlsplit(url).hostname}: HTTP {response.status_code}"
                    if response.status_code in school_rest.REFUSED_STATUS:
                        raise BlockedError(message, status=response.status_code)
                    raise FetchError(message)
                response.encoding = "utf-8"
                if 'name="userpwd"' in response.text:
                    raise FetchError("로그인 화면이 돌아왔어요")
                if self._pending_clear:
                    _clear_backoff()  # 보호된 페이지가 실제로 열린 뒤에만 쉼 표지를 지운다.
                    self._pending_clear = False
                return response.text
            self._login(str(response.url), urlsplit(url).hostname or "")
        raise FetchError("학교 로그인 뒤에도 로그인 화면으로 돌아와요")

    def get_bytes(self, url: str, *, raise_too_large: bool = False,
                  failure: list[str] | None = None) -> ImageData | None:
        """그림을 스트리밍한다. 사이트당 최초 로그인만 허용하고 기존 쿠키를 재사용한다.

        fetch_image와 같은 Content-Type·매직 바이트 검사와 MAX_IMAGE_BYTES 상한을 쓴다.
        응답 헤더·쿠키·로그인 HTML은 반환하지 않는다.
        """
        if not _school_host(url):
            raise FetchError("로그인 그림 주소가 학교 주소가 아니에요")
        try:
            site = urlsplit(url).hostname or ""
            for _ in range(2):
                response = self._follow(url, stream=True)
                try:
                    if urlsplit(str(response.url)).hostname == LOGIN_HOST and site not in _login_attempted:
                        login_url = str(response.url)
                    else:
                        image = _read_image_response(response, url, raise_too_large=raise_too_large,
                                                     failure=failure)
                        if image is not None and self._pending_clear:
                            _clear_backoff()
                            self._pending_clear = False
                        return image
                finally:
                    response.close()
                self._login(login_url, site)
            if failure is not None:
                failure.append("not-image")
            return None
        except ImageTooLarge:
            raise
        except httpx.HTTPStatusError as exc:
            if failure is not None:
                failure.append(f"http-{exc.response.status_code}")
            return None
        except httpx.TimeoutException:
            raise httpx.TimeoutException("로그인 그림 요청 시간 초과") from None
        except (httpx.HTTPError, FetchError):
            # 전송 오류에는 URL·쿠키 등이 포함될 수 있어 원래 예외 체인을 노출하지 않는다.
            raise FetchError("로그인 그림 요청 실패") from None
        except (ValueError, OSError):
            if failure is not None:
                failure.append("error")
            return None

    def _follow(self, url: str, hops: int = 8, *, stream: bool = False) -> httpx.Response:
        def request(target: str) -> httpx.Response:
            _check_rest(target)
            if stream:
                req = self._client.build_request("GET", target, headers={"Accept-Encoding": "identity"})
                response = self._client.send(req, stream=True)
            else:
                response = self._client.get(target)
            school_rest.note_status(target, response.status_code, response.headers.get("Retry-After"))
            # 로그인 화면이 거절하면 그 뒤에 자격 증명을 보내지 않는다.
            if response.status_code in school_rest.REFUSED_STATUS and urlsplit(target).hostname == LOGIN_HOST:
                response.close()
                raise BlockedError(f"{LOGIN_HOST}: HTTP {response.status_code}")
            return response

        for _ in range(hops):
            try:
                response = request(url)
            except httpx.HTTPError as exc:
                if stream:
                    raise
                raise FetchError("로그인 게시판 요청 실패") from exc
            if response.is_redirect and response.headers.get("location"):
                url = str(response.url.join(response.headers["location"]))
                response.close()
                if not _school_host(url):
                    raise FetchError("학교 밖 주소로 넘어가요")
                if urlsplit(url).hostname == LOGIN_HOST:
                    try:
                        return request(url)
                    except httpx.HTTPError as exc:
                        if stream:
                            raise
                        # 그대로 두면 수집이 잡지 못해 실행 전체가 멈춘다.
                        raise FetchError("로그인 게시판 요청 실패") from exc
                continue
            return response
        raise FetchError("리디렉션이 너무 많아요")

    def _login(self, login_page_url: str, site: str) -> None:
        """로그인 시도 전체를 프로세스 간 잠금으로 감싼다(두 프로세스가 동시에 자격 증명을 보내지 못하게)."""
        lock_path = STATE_PATH.with_suffix(".lock")
        try:
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            handle = lock_path.open("a")
        except OSError as exc:
            raise FetchError("학교 로그인 잠금을 만들 수 없어 로그인하지 않아요") from exc
        try:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise FetchError("다른 프로세스가 학교 로그인 중이에요") from exc
            self._login_locked(login_page_url, site)
        finally:
            handle.close()

    def _login_locked(self, login_page_url: str, site: str) -> None:
        global _failed_in_process
        user, password = os.environ.get("SKKU_ID", ""), os.environ.get("SKKU_PW", "")
        if not user or not password:
            raise FetchError("학교 로그인 정보가 서버에 없어요")
        if site in _login_attempted:  # 한 사이트에서 로그인은 실행당 한 번뿐이다(성공했는데도 로그인 화면으로 돌아오면 멈춘다).
            _failed_in_process = True
            _set_backoff()
            raise FetchError("학교 로그인 뒤에도 로그인 화면으로 돌아와요")
        if _failed_in_process or time.time() < _backoff_until():
            raise FetchError("학교 로그인이 쉬는 중이에요")
        # 시도 전에 쉼 표지를 먼저 쓴다: 어떤 이유로 실패하든(점검 화면, 5xx, 쿠키 미설정) 다음 실행이 곧바로 다시 시도하지 않는다.
        # 표지를 쓸 수 없으면 로그인하지 않는다(계정 잠금 방지가 우선).
        if not _set_backoff():
            _failed_in_process = True
            raise FetchError("학교 로그인 상태를 기록할 수 없어 로그인하지 않아요")
        _login_attempted.add(site)
        body = {"userid": user.strip(), "userpwd": base64.b64encode(password.encode()).decode(), "lang": "ko"}
        try:
            reply = self._client.post(f"https://{LOGIN_HOST}/loginAction", json=body,
                                      headers={"Referer": login_page_url})
            data = reply.json()
        except (httpx.HTTPError, ValueError) as exc:
            _failed_in_process = True
            raise FetchError("학교 로그인 요청 실패") from exc
        if not isinstance(data, dict) or data.get("returnCode") != "success" or not data.get("returnUrl"):
            _failed_in_process = True
            raw = str(data.get("ERROR_KEY") or data.get("returnCode") or "unknown") if isinstance(data, dict) else "unknown"
            reason = raw if re.fullmatch(r"[A-Za-z0-9_-]{1,32}", raw) else "unknown"
            raise FetchError(f"학교 로그인 실패({reason})")
        # 돌아갈 주소가 사이트 쿠키를 심는다.
        target = str(data["returnUrl"])
        if not _school_host(target):
            raise FetchError("로그인 뒤 돌아갈 주소가 학교 주소가 아니에요")
        # 학교 로그인 화면의 redirectUrl()과 같다: 돌아갈 주소로 토큰을 폼으로 POST해야 사이트 쿠키가 심긴다.
        # 학교 서버는 로그인 응답에서 pToken·uid·loginUserID 쿠키를 값과 함께 한 번, 값 없이 한 번 더 보낸다. 브라우저는
        # 값이 있는 쪽을 쓰므로, 값이 있는 첫 쿠키를 직접 심는다(httpx는 빈 값으로 덮어써서 로그인이 안 됐다, 2026-12-14 서버 확인).
        first: dict[str, str] = {}
        for header in reply.headers.get_list("set-cookie"):
            name, _, rest = header.partition("=")
            value = rest.partition(";")[0]
            if value and name not in first and name in ("pToken", "uid", "loginUserID"):
                first[name] = value
        for name, value in first.items():
            self._client.cookies.set(name, value, domain=".skku.edu", path="/")
        token = first.get("pToken") or str(data.get("pToken") or "")
        form = {"retPage": "xxx", "uid": first.get("uid", ""), "pToken": token, "lang": "ko", "tmpToken": token}
        try:
            request = self._client.build_request("POST", target, data=form,
                                                headers={"Referer": f"https://{LOGIN_HOST}/",
                                                         "Origin": f"https://{LOGIN_HOST}"})
            landed = self._client.send(request, stream=True)
        except httpx.HTTPError as exc:
            raise FetchError("로그인 뒤 사이트 연결 실패") from exc
        try:
            if landed.is_redirect and landed.headers.get("location"):
                nxt = str(landed.url.join(landed.headers["location"]))
                if nxt.startswith("http://"):
                    nxt = "https://" + nxt[len("http://"):].replace(":80/", "/", 1)  # 사이트가 http://…:80으로 돌려보낸다
                if _school_host(nxt):
                    # 여기서는 쿠키만 필요하다. 그림으로 돌아와도 본문을 미리 읽어 크기 제한을 우회하지 않는다.
                    self._follow(nxt, stream=True).close()
        finally:
            landed.close()
        self._pending_clear = True


_shared: Session | None = None


def shared_session() -> Session:
    """한 번 실행(프로세스) 안에서 로그인 세션 하나를 같이 쓴다."""
    global _shared
    if _shared is None:
        _shared = Session()
    return _shared
