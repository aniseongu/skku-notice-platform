"""학교 서버가 거절(429, 게시판 목록의 403)하거나 연결이 안 되면 그 호스트를 잠시 쉰다.

글·그림·첨부·로그인·게시판 확인(board_probe)의 403은 그 항목만의 문제로 보고 쉬지 않는다.

상태 파일에 {호스트: 쉼이 끝나는 시각}을 남겨 다음 실행과 다른 워커(OCR)가 함께 지킨다.
파일이 깨졌거나 못 쓰면 수집은 멈추지 않고, 같은 실행 안에서만 쉰다.
"""
import fcntl
import json
import logging
import os
import time
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit

from skku_notice import school_gateway

LOGGER = logging.getLogger(__name__)
STATE_PATH = Path(os.environ.get("SKKU_SCHOOL_REST_STATE", "/var/lib/skku-notice/school-rest.json"))
REFUSED_STATUS = {403, 429}
REFUSED_SECONDS = 50 * 60   # 다음 정기 수집(1시간 뒤)은 다시 시도할 수 있게 한 시간보다 조금 짧게 쉰다
TIMEOUT_SECONDS = 15 * 60
TIMEOUT_STREAK = 2
CONNECT_TIMEOUT = 10
# 학과마다 호스트가 달라도 같은 대역이라, 서로 다른 쪽이 연달아 연결되지 않으면 *.skku.edu 전체를 쉰다.
SCHOOL_WIDE = "*.skku.edu"
SCHOOL_STREAK = 3
# 서울에서도 일시적인 503이 있다. 다음 정기 수집은 허용하되 반복 장애에는 긴 쉼(REFUSED_SECONDS)을 지킨다.
RECENT_503 = "@recent-503"
RECURRENCE_WINDOW = 2 * 60 * 60
FIRST_503_SECONDS = 15 * 60
MIN_SECONDS = 60
MAX_SECONDS = 6 * 60 * 60   # 터무니없는 Retry-After로 오래 멈추지 않게 하는 상한
# *.skku.edu가 아닌 학교 게시판 호스트.
OTHER_SCHOOL_HOSTS = frozenset({
    "skkumed.ac.kr", "www.skkumed.ac.kr", "aibootcamp-skku.co.kr", "www.aibootcamp-skku.co.kr",
    "skkustartup.kr", "www.skkustartup.kr",
})
# 현장실습지원센터는 지금 방식을 유지한다(사용자 지시).
EXEMPT_HOSTS = frozenset({"tollgate.skku.edu"})

_run_blocked: set[str] = set()
_timeouts: dict[str, int] = {}
_school_timeouts: set[str] = set()
_unavailable: set[str] = set()


def reset() -> None:
    """실행을 시작할 때 부른다(상태 파일의 쉼은 남는다)."""
    _run_blocked.clear()
    _timeouts.clear()
    _school_timeouts.clear()
    _unavailable.clear()
    school_gateway.reset()


def _school_wide(host: str) -> bool:
    return host == "skku.edu" or host.endswith(".skku.edu")


def guarded(url: str) -> bool:
    return _guarded_host(url) is not None


def _guarded_host(url: str) -> str | None:
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        return None
    school = _school_wide(host) or host in OTHER_SCHOOL_HOSTS
    return host if school and host not in EXEMPT_HOSTS else None


def _load(*, include_history: bool = False) -> dict[str, float]:
    try:
        data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        now = time.time()
        # 끝난 쉼, 숫자가 아니거나 상한을 넘는 값은 버린다(NaN은 비교가 모두 거짓이다).
        return {host: until for host, until in data.items()
                if (include_history or host != RECENT_503)
                and type(until) in (int, float) and now < until <= now + MAX_SECONDS}
    except (OSError, ValueError, AttributeError, RecursionError):
        return {}


def resting_hosts() -> list[str]:
    stranded = {SCHOOL_WIDE} if school_gateway.stranded() else set()
    return sorted(_run_blocked | set(_load()) | stranded)


def resting(url: str) -> bool:
    host = _guarded_host(url)
    if host is None:
        return False
    if _school_wide(host) and school_gateway.stranded():
        return True
    blocked = _run_blocked | set(_load())
    return host in blocked or _school_wide(host) and SCHOOL_WIDE in blocked


def _rest(host: str, seconds: float, *, seoul_503: bool = False) -> float:
    _run_blocked.add(host)
    try:
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        with STATE_PATH.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            state = _load(include_history=True)
            if seoul_503:
                if RECENT_503 not in state:
                    seconds = FIRST_503_SECONDS
                state[RECENT_503] = time.time() + RECURRENCE_WINDOW
            state[host] = max(state.get(host, 0), time.time() + seconds)
            tmp = STATE_PATH.with_suffix(".tmp")
            tmp.write_text(json.dumps(state), encoding="utf-8")
            tmp.replace(STATE_PATH)
    except OSError:
        LOGGER.warning("학교 서버 쉼 상태를 저장하지 못했어요")
    return seconds


def _retry_after(value: str | None) -> float:
    text = (value or "").strip()
    try:
        seconds = (float(text) if text.isascii() and text.isdigit()
                   else parsedate_to_datetime(text).timestamp() - time.time())
    except (TypeError, ValueError, OverflowError, OSError):
        return REFUSED_SECONDS
    return min(max(seconds, MIN_SECONDS), MAX_SECONDS)


def note_status(url: str, status: int, retry_after: str | None = None) -> bool:
    """응답을 받을 때마다 부른다. 429 또는 Retry-After가 있는 503으로 쉬기 시작했으면 True."""
    host = _guarded_host(url)
    if host is None:
        return False
    _timeouts.pop(host, None)
    if _school_wide(host):
        _school_timeouts.clear()
        if status < 500:
            _unavailable.clear()
    if status != 429 and not (status == 503 and retry_after):
        return False
    seconds = _retry_after(retry_after)
    LOGGER.warning("학교 서버 거절: %s HTTP %s, %d초 쉬어요", host, status, seconds)
    _rest(host, seconds)
    return True


def note_list_forbidden(url: str) -> bool:
    """게시판 목록이 403이면 부른다. 학교 호스트라 쉬기 시작했으면 True."""
    host = _guarded_host(url)
    if host is None:
        return False
    LOGGER.warning("학교 서버 거절: %s HTTP 403, %d초 쉬어요", host, REFUSED_SECONDS)
    _rest(host, REFUSED_SECONDS)
    return True


def note_list_unavailable(url: str) -> bool:
    """게시판 목록이 503이면 부른다. 서로 다른 목록이 연달아 503이면 학교가 거절하는 것이라
    *.skku.edu 전체를 쉰다(2026-12-26 창구 요청 127건이 모두 503). 쉬기 시작했으면 True."""
    host = _guarded_host(url)
    if host is None or not _school_wide(host):
        return False
    _unavailable.add(url)
    if len(_unavailable) < SCHOOL_STREAK:
        return False
    seconds = _rest(SCHOOL_WIDE, REFUSED_SECONDS, seoul_503=school_gateway.gateway_only())
    LOGGER.warning("학교 서버 거절: 게시판 %d곳이 HTTP 503, %s 전체를 %d초 쉬어요",
                   len(_unavailable), SCHOOL_WIDE, seconds)
    return True


def note_connect_timeout(url: str) -> None:
    """등록 게시판의 목록 요청이 연결 시간 초과로 끝날 때만 부른다(403과 같은 기준). 연달아면 쉰다.

    본문·그림·첨부 주소는 글쓴이나 사용자가 정할 수 있어 여기에 세지 않는다."""
    host = _guarded_host(url)
    if host is None:
        return
    _timeouts[host] = _timeouts.get(host, 0) + 1
    if _timeouts[host] >= TIMEOUT_STREAK:
        LOGGER.warning(
            "학교 서버 연결 시간 초과 %d번: %s, %d초 쉬어요", _timeouts[host], host, TIMEOUT_SECONDS)
        _rest(host, TIMEOUT_SECONDS)
    # 창구를 쓸 수 있으면 다른 학과까지 쉬게 하지 않는다(연결이 간헐적으로 안 될 뿐이다).
    if _school_wide(host) and not school_gateway.usable(url):
        _school_timeouts.add(url)
        if len(_school_timeouts) >= SCHOOL_STREAK:
            LOGGER.warning("학교 서버 %d곳이 연달아 연결되지 않아 %s 전체를 %d초 쉬어요",
                           len(_school_timeouts), SCHOOL_WIDE, TIMEOUT_SECONDS)
            _rest(SCHOOL_WIDE, TIMEOUT_SECONDS)
