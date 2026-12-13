# ruff: noqa: E501  (한국어 설명과 오류 문구)
"""학교 로그인이 필요한 게시판을 서버가 읽도록 로그인 세션을 만든다(사용자 결정 2026-12-13).

아이디·비밀번호는 환경 변수(SKKU_ID, SKKU_PW)에서만 읽는다. 로그, 오류 문구, 파일에 남기지 않는다.
학교 로그인 화면(login.skku.edu)이 쓰는 방식과 같다: 보호된 주소로 가면 login.skku.edu로 넘어가고,
loginAction에 JSON을 보내면(비밀번호는 base64, 전송 구간은 TLS) 돌아갈 주소가 오고, 그 주소가 사이트 쿠키를 심는다.
로그인 실패는 한 번만 시도하고 쉼 구간(BACKOFF_SECONDS) 동안 다시 시도하지 않는다(10분 입력 제한과 계정 잠금 방지).
"""

import base64
import json
import logging
import os
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from skku_notice.fetch import FetchError, UnsafeURL, _validate_notice_url

LOGGER = logging.getLogger(__name__)
LOGIN_HOST = "login.skku.edu"
BACKOFF_SECONDS = 3 * 60 * 60
STATE_PATH = Path(os.environ.get("SKKU_LOGIN_STATE", "/var/lib/skku-notice/skku-login-state.json"))
_failed_in_process = False
_login_attempted = False


def reset() -> None:
    global _failed_in_process, _login_attempted
    _failed_in_process = False
    _login_attempted = False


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
        self._client = httpx.Client(headers={"User-Agent": user_agent, "Accept-Language": "ko"}, timeout=timeout,
                                    follow_redirects=False, transport=transport)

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
                    raise FetchError(f"{urlsplit(url).hostname}: HTTP {response.status_code}")
                response.encoding = "utf-8"
                return response.text
            self._login(str(response.url))
        raise FetchError("학교 로그인 뒤에도 로그인 화면으로 돌아와요")

    def _follow(self, url: str, hops: int = 8) -> httpx.Response:
        for _ in range(hops):
            try:
                response = self._client.get(url)
            except httpx.HTTPError as exc:
                raise FetchError("로그인 게시판 요청 실패") from exc
            if response.is_redirect and response.headers.get("location"):
                url = str(response.url.join(response.headers["location"]))
                if not _school_host(url):
                    raise FetchError("학교 밖 주소로 넘어가요")
                if urlsplit(url).hostname == LOGIN_HOST:
                    return self._client.get(url)
                continue
            return response
        raise FetchError("리디렉션이 너무 많아요")

    def _login(self, login_page_url: str) -> None:
        global _failed_in_process, _login_attempted
        user, password = os.environ.get("SKKU_ID", ""), os.environ.get("SKKU_PW", "")
        if not user or not password:
            raise FetchError("학교 로그인 정보가 서버에 없어요")
        if _failed_in_process or time.time() < _backoff_until():
            raise FetchError("학교 로그인이 쉬는 중이에요")
        if _login_attempted:  # 한 실행에서 로그인은 한 번뿐이다(성공했는데도 로그인 화면으로 돌아오면 멈춘다).
            _failed_in_process = True
            _set_backoff()
            raise FetchError("학교 로그인 뒤에도 로그인 화면으로 돌아와요")
        # 시도 전에 쉼 표지를 먼저 쓴다: 어떤 이유로 실패하든(점검 화면, 5xx, 쿠키 미설정) 다음 실행이 곧바로 다시 시도하지 않는다.
        # 표지를 쓸 수 없으면 로그인하지 않는다(계정 잠금 방지가 우선).
        if not _set_backoff():
            _failed_in_process = True
            raise FetchError("학교 로그인 상태를 기록할 수 없어 로그인하지 않아요")
        _login_attempted = True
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
        token = str(data.get("pToken") or self._client.cookies.get("pToken") or "")
        form = {"retPage": "xxx", "uid": "", "pToken": token, "lang": "ko", "tmpToken": token}
        try:
            landed = self._client.post(target, data=form, headers={"Referer": f"https://{LOGIN_HOST}/"})
        except httpx.HTTPError as exc:
            raise FetchError("로그인 뒤 사이트 연결 실패") from exc
        if landed.is_redirect and landed.headers.get("location"):
            nxt = str(landed.url.join(landed.headers["location"]))
            if _school_host(nxt):
                self._follow(nxt)
        _clear_backoff()  # 여기까지 왔으면 로그인이 됐다. 다음 실행은 다시 로그인할 수 있다.


_shared: Session | None = None


def shared_session() -> Session:
    """한 번 실행(프로세스) 안에서 로그인 세션 하나를 같이 쓴다."""
    global _shared
    if _shared is None:
        _shared = Session()
    return _shared
