"""학교 요청은 SKKU_SCHOOL_GATEWAY_ONLY=1이면 처음부터, 그 외에는 직접 연결 실패 시 서울 Lambda를 거친다.

전용 모드에서는 설정 누락이나 한도 소진 시에도 학교로 직접 연결하지 않는다.
https·443·*.skku.edu의 GET/HEAD와 학교 로그인·아이캠퍼스 LTI의 고정 POST(post_allowed)만 보낸다.
Authorization은 canvas.skku.edu로 가는 요청에만 싣는다(사용자의 아이캠퍼스 토큰, call).
본문·쿠키는 로그에 남기지 않는다.
botocore 대신 hmac으로 서명한다: 수집·OCR venv에 boto3 계열이 없고, 1GB 서버의 두 venv에
큰 의존성을 더할 만큼 서명이 복잡하지 않다(POST 한 가지, 쿼리 없음).
하루 호출 상한(SCHOOL_GATEWAY_DAILY_LIMIT)을 상태 파일에 세어 수집·OCR이 함께 지킨다.
아이캠퍼스 워커는 사용자와 파일이 달라 own_budget으로 따로 센다.
"""

import atexit
import base64
import fcntl
import hashlib
import hmac
import json
import logging
import os
import re
import threading
import time
import zlib
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import httpx

LOGGER = logging.getLogger(__name__)
LOGIN_HOST = "login.skku.edu"
BOARD_HOSTS = frozenset({"sce.skku.edu", "semi.skku.edu"})   # Lambda의 허용 목록과 같게
BOARD_POST_PATH = r"(?:/[A-Za-z0-9_-]+)*/[A-Za-z0-9_]*[Pp]roc\.do"
CANVAS_HOST = "canvas.skku.edu"
CANVAS_POST_PATH = r"/learningx/(?:lti(?:/[A-Za-z0-9_-]+)*|launch|sso)/?"   # learningx.py의 LTI 양식
STATE_PATH = Path(os.environ.get("SKKU_GATEWAY_STATE", "/var/lib/skku-notice/school-gateway-usage.json"))
# 정상 추정(하루 약 4,000)의 2.4배. 아이캠퍼스 워커의 상한(2,400)과 더해 AWS 하루 경보 12,000을 넘지 않는다.
DAILY_LIMIT = 9600
# 한 실행에서 서로 다른 호스트 두 곳에 직접 연결이 안 되면 그 뒤로는 바로 창구로 간다.
DIRECT_DEAD_HOSTS = 2
# 창구 자체가 연달아 고장이거나 누적 시간이 넘으면 이번 실행에서는 끈다(30분 주기·20분 제한).
MAX_FAILURES = 3
TIME_BUDGET = 600.0
# 창구의 최악(새 실행 환경의 첫 연결 60초 + 읽기 18초, 함수 제한 90초)보다 길게 기다린다.
CALL_TIMEOUT = httpx.Timeout(100.0, connect=5.0)
# 창구는 멀쩡하고 학교 쪽이 안 된 것. 창구 고장으로 세지 않는다(school_rest가 학교를 쉰다).
SCHOOL_ERRORS = frozenset({"connect", "timeout", "read", "truncated", "tls", "private", "url", "method"})
FORWARD_HEADERS = ("user-agent", "accept", "accept-language", "range", "if-match", "if-none-match",
                   "if-modified-since", "if-unmodified-since", "if-range",
                   "cookie", "content-type", "referer", "origin", "authorization")

# 등록된 게시판의 목록 요청 중인지. 글쓴이·사용자가 주소를 정할 수 있는 그 밖의 요청은
# 전역 상태(직접 연결 포기, 창구 고장 끄기)를 움직이지 못하고 하루 상한·시간의 절반만 쓴다.
_listing = ContextVar("school_gateway_listing", default=False)
_down: set[str] = set()         # 목록 요청이 직접 연결에 실패한 호스트
_other_down: set[str] = set()   # 그 밖의 요청이 실패한 호스트(그 호스트만 건너뛴다)
_direct_ok = False    # 이번 실행에서 직접 연결이 한 번이라도 됐는지
_failures = 0
_spent = 0.0
_other_spent = 0.0
_pending = 0          # 파일에 아직 더하지 않은 수
_pending_other = 0    # 그중 목록이 아닌 요청
_pending_day = ""
_pending_seconds = 0.0
_pending_exits = 0
_pending_other_seconds = 0.0   # 그중 목록이 아닌 요청
_pending_other_exits = 0
_seconds_warned = False
# Lambda 사용 시간(hold 포함, 서버가 잰 초)의 하루(UTC) 상한. 256MB라 16,000초가 4,000 GB-초이고,
# 아이캠퍼스 몫과 더해 월 약 15.5만 GB-초로 자동 정지선 20만 아래다.
# 건수처럼 목록이 아닌 요청은 시간과 출구 교체도 절반까지만 쓴다(그림·본문이 게시판 목록을 막지 않게).
DAILY_SECONDS = 16000
CANVAS_DAILY_SECONDS = 4000   # own_budget 안(아이캠퍼스)
# 상한은 보내기 전에만 보므로 마지막 호출과 저장 전 몫만큼은 넘을 수 있다(작아서 그대로 둔다).
# 요청마다 쓰지 않고 이만큼 모아 쓴다(프로세스가 죽으면 이보다 적게 덜 세어진다).
FLUSH_EVERY = 20
_limit_warned = False
_own_limit: int | None = None   # own_budget 안에서만
_deadline: float | None = None


# 막힌 출구(학교가 본문 없는 503만 주는 Lambda 실행 환경)를 만나면 그 환경을 hold로 붙잡고
# 같은 요청을 다시 보낸다. 한 실행에서 MAX_EXIT_CHANGES번, 하루 DAILY_EXITS번까지.
# 진짜 점검 503도 새 환경에서는 막힘과 구분되지 않아 실행당 이만큼 더 보낸다(이 상한으로 충분하다).
MAX_EXIT_CHANGES = 3
DAILY_EXITS = 30
CANVAS_DAILY_EXITS = 10
# 동시에 띄우는 hold. 워커 셋이 겹쳐도 3 × (요청 1 + hold 2) = 9로 동시 실행 한도 10 안이다.
MAX_HOLDS = 2
HOLD_CHARGE = 3.0     # hold 하나에 셈하는 초(Lambda 2초 + 여유)
_exhausted_warned = _exit_cap_warned = False
HOLD_LEAD = 0.5       # hold가 먼저 실행 환경을 잡게 기다리는 시간
_exit_changes = 0
_blocked_seen = 0
_holds: list[threading.Thread] = []


class TooLarge(httpx.ReadError):
    """창구의 응답 상한을 넘는다."""


# 풀린 뒤 크기 상한(작게 압축한 큰 본문으로 1GB 서버의 메모리를 채우지 못하게).
MAX_DECODED = 12 * 1024 * 1024
CRAWLED_DOMAINS = ("skku.edu", "skkumed.ac.kr", "aibootcamp-skku.co.kr", "skkustartup.kr",
                   "linkareer.com", "jasoseol.com")


COMPRESSIONS = frozenset({"gzip", "x-gzip", "deflate", "br", "zstd", "compress"})


def bounded(response: httpx.Response) -> httpx.Response:
    """압축된 응답을 조금씩 풀며 상한에서 끊는다. gzip·deflate 밖의 방식은 받지 않는다."""
    tokens = response.headers.get("content-encoding", "").lower().split(",")
    used = [token.strip() for token in tokens if token.strip() in COMPRESSIONS]
    if not used:
        return response   # identity, UTF-8, none 같은 값은 전처럼 그대로
    encoding = used[0]
    data, raw_size, decoder = bytearray(), 0, None
    try:
        if len(used) > 1 or encoding not in ("gzip", "x-gzip", "deflate"):
            raise TooLarge("unsupported content encoding")
        for chunk in response.stream:
            raw_size += len(chunk)
            if raw_size > MAX_DECODED:
                raise TooLarge("compressed body limit")
            if decoder is None and chunk:
                # deflate는 zlib 머리가 있는 것과 없는 것이 있다.
                wbits = (zlib.MAX_WBITS | 32 if encoding != "deflate" or chunk[0] & 0x0F == 8
                         else -zlib.MAX_WBITS)
                decoder = zlib.decompressobj(wbits)
            if decoder is not None:
                data.extend(decoder.decompress(chunk, MAX_DECODED - len(data) + 1))
                if len(data) > MAX_DECODED:
                    raise TooLarge("decoded body limit")
    except zlib.error as exc:
        raise TooLarge("broken compressed body") from exc
    finally:
        response.stream.close()
    headers = [(k, v) for k, v in response.headers.raw
               if k.lower() not in (b"content-encoding", b"content-length", b"transfer-encoding")]
    content = bytes(data)
    data.clear()
    return httpx.Response(response.status_code, headers=headers, stream=httpx.ByteStream(content),
                          extensions=response.extensions)


_send = httpx.HTTPTransport.handle_request


def _bounded_send(transport: httpx.HTTPTransport, request: httpx.Request) -> httpx.Response:
    host = request.url.host
    if not any(host == domain or host.endswith("." + domain) for domain in CRAWLED_DOMAINS):
        return _send(transport, request)   # Supabase 등은 그대로
    if request.headers.get("accept-encoding") != "identity":
        request.headers["accept-encoding"] = "gzip, deflate"
    return bounded(_send(transport, request))


# httpx.get, Client, 로그인 세션이 모두 거치는 한 곳이라 여기에 건다.
httpx.HTTPTransport.handle_request = _bounded_send


@contextmanager
def board_list(on: bool = True):
    token = _listing.set(on)
    try:
        yield
    finally:
        _listing.reset(token)


@contextmanager
def own_budget(daily: int, seconds: float):
    """따로 도는 워커(아이캠퍼스): 자기 상태 파일에 자기 하루 상한으로 세고,
    seconds 뒤에는 창구로 보내지 않는다.

    이 프로세스의 요청이 본 요청이라 목록처럼 다룬다(상한 전체를 쓰고, 창구가 연달아 고장이면 끈다).
    """
    global _own_limit, _deadline
    _own_limit, _deadline = daily, time.monotonic() + seconds
    try:
        with board_list():
            yield
    finally:
        flush()
        _own_limit = _deadline = None


def report_exits() -> None:
    """실행이 끝날 때 출구를 바꾼 수를 남긴다."""
    global _exit_changes, _blocked_seen, _exhausted_warned, _exit_cap_warned
    _exhausted_warned = _exit_cap_warned = False
    if _blocked_seen:
        LOGGER.warning("학교 창구 출구 교체 %d회, 막힘 %d회", _exit_changes, _blocked_seen)
    _exit_changes = _blocked_seen = 0
    _holds.clear()


atexit.register(report_exits)


def _past_deadline() -> bool:
    return _deadline is not None and time.monotonic() >= _deadline


def reset() -> None:
    global _failures, _spent, _other_spent, _limit_warned, _direct_ok, _seconds_warned
    _seconds_warned = False
    report_exits()
    _direct_ok = False
    flush()
    _down.clear()
    _other_down.clear()
    _failures, _spent, _other_spent, _limit_warned = 0, 0.0, 0.0, False


def _settings() -> tuple[str, str, str, str | None] | None:
    url = os.environ.get("SCHOOL_GATEWAY_URL", "").strip()
    key = os.environ.get("AWS_ACCESS_KEY_ID", "").strip()
    secret = os.environ.get("AWS_SECRET_ACCESS_KEY", "").strip()
    if not (url and key and secret):
        return None
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not re.fullmatch(
            r"[a-z0-9]+\.lambda-url\.[a-z0-9-]+\.on\.aws", parsed.netloc):
        return None
    return f"https://{parsed.netloc}/", key, secret, os.environ.get("AWS_SESSION_TOKEN") or None


def daily_limit() -> int:
    if _own_limit is not None:
        return _own_limit
    try:
        return int(os.environ.get("SCHOOL_GATEWAY_DAILY_LIMIT") or DAILY_LIMIT)
    except ValueError:
        return DAILY_LIMIT


def _saved(day: str) -> dict:
    """파일의 하루 수. count 건수, seconds 사용 초, exits 출구 교체와 그중 목록이 아닌 것(other*).
    옛 형식에 없는 값은 0."""
    try:
        data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        if data["day"] == day:
            return {"count": int(data["count"]), "other": int(data.get("other", 0)),
                    "seconds": float(data.get("seconds", 0)), "exits": int(data.get("exits", 0)),
                    "other_seconds": float(data.get("other_seconds", 0)),
                    "other_exits": int(data.get("other_exits", 0))}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return {"count": 0, "other": 0, "seconds": 0.0, "exits": 0, "other_seconds": 0.0, "other_exits": 0}


def _used(today: str) -> dict:
    """오늘(UTC) 쓴 것. 아직 파일에 안 더한 것까지."""
    used = _saved(today)
    if _pending_day == today:
        for name, value in (("count", _pending), ("other", _pending_other),
                            ("seconds", _pending_seconds), ("exits", _pending_exits),
                            ("other_seconds", _pending_other_seconds),
                            ("other_exits", _pending_other_exits)):
            used[name] += value
    return used


def _newer_day_saved(day: str) -> bool:
    try:
        return str(json.loads(STATE_PATH.read_text(encoding="utf-8"))["day"]) > day
    except (OSError, ValueError, KeyError, TypeError):
        return False


def flush() -> None:
    """모아 둔 수를 파일에 더한다. 못 쓰면 메모리에 남겨 이 실행의 상한 계산에 쓴다."""
    global _pending, _pending_other, _pending_seconds, _pending_exits
    global _pending_other_seconds, _pending_other_exits
    if not (_pending or _pending_seconds or _pending_exits):
        return
    try:
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        with STATE_PATH.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            # 자정 뒤에 늦게 저장하는 전날 몫은 버린다. 새날의 파일을 덮지 않는다.
            if not _newer_day_saved(_pending_day):
                tmp = STATE_PATH.with_suffix(".tmp")
                tmp.write_text(json.dumps({"day": _pending_day, **_used(_pending_day)}), encoding="utf-8")
                tmp.replace(STATE_PATH)
        _pending = _pending_other = _pending_exits = _pending_other_exits = 0
        _pending_seconds = _pending_other_seconds = 0.0
    except OSError:
        LOGGER.warning("학교 창구 사용량을 저장하지 못했어요")


atexit.register(flush)


def _under_limit() -> bool:
    global _limit_warned, _seconds_warned
    used = _used(datetime.now(UTC).date().isoformat())
    seconds = DAILY_SECONDS if _own_limit is None else CANVAS_DAILY_SECONDS
    if used["seconds"] >= seconds or not _listing.get() and used["other_seconds"] >= seconds // 2:
        if not _seconds_warned:
            _seconds_warned = True
            LOGGER.warning("학교 창구 하루 사용 시간 상한(%d초, 목록 밖은 절반)에 닿았어요", seconds)
        return False
    if used["count"] < daily_limit() and (_listing.get() or used["other"] < daily_limit() // 2):
        return True
    if not _limit_warned:
        _limit_warned = True
        LOGGER.warning("학교 창구 하루 상한(%d건, 목록 밖은 절반)에 닿았어요", daily_limit())
    return False


def _take() -> bool:
    """보내기 전에 한 건을 센다. 상한이면 False."""
    global _pending, _pending_other, _pending_day, _pending_seconds, _pending_exits
    global _pending_other_seconds, _pending_other_exits
    today = datetime.now(UTC).date().isoformat()
    if not _under_limit():
        flush()
        return False
    if _pending_day != today:
        flush()
        _pending = _pending_other = _pending_exits = _pending_other_exits = 0
        _pending_seconds = _pending_other_seconds = 0.0
        _pending_day = today
    _pending += 1
    _pending_other += 0 if _listing.get() else 1
    if _pending >= FLUSH_EVERY:
        flush()
    return True


def _add_seconds(seconds: float) -> None:
    global _pending_seconds, _pending_other_seconds
    _pending_seconds += seconds
    _pending_other_seconds += 0 if _listing.get() else seconds
    if _pending_seconds >= 60:
        flush()


def _exit_allowed() -> bool:
    global _exit_cap_warned
    limit = DAILY_EXITS if _own_limit is None else CANVAS_DAILY_EXITS
    used = _used(datetime.now(UTC).date().isoformat())
    if used["exits"] < limit and (_listing.get() or used["other_exits"] < limit // 2):
        return True
    if not _exit_cap_warned:
        _exit_cap_warned = True
        LOGGER.warning("학교 창구 출구 교체 하루 상한(%d회, 목록 밖은 절반)에 닿았어요", limit)
    return False


def enabled() -> bool:
    return (_settings() is not None and _failures < MAX_FAILURES and _spent < TIME_BUDGET
            and (_listing.get() or _other_spent < TIME_BUDGET / 2) and _under_limit())


def requires_gateway(url: str) -> bool:
    """허용하지 않는 포트나 HTTP로 리디렉션돼도 학교에 직접 연결하지 않는다."""
    if not gateway_only():
        return False
    host = (urlsplit(url).hostname or "").rstrip(".")
    return host == "skku.edu" or host.endswith(".skku.edu")


def eligible(url: str) -> bool:
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower()
        return (parsed.scheme == "https" and parsed.port in (None, 443) and parsed.username is None
                and parsed.password is None
                and (host == "skku.edu" or host.endswith(".skku.edu")))
    except ValueError:
        return False


def post_allowed(url: str) -> bool:
    """skku_login과 learningx가 POST하는 곳만."""
    if not eligible(url):
        return False
    parsed = urlsplit(url)
    if parsed.hostname == CANVAS_HOST:
        return re.fullmatch(CANVAS_POST_PATH, parsed.path) is not None
    if parsed.hostname == LOGIN_HOST:
        return parsed.path == "/loginAction" and not parsed.query
    return parsed.hostname in BOARD_HOSTS and re.fullmatch(BOARD_POST_PATH, parsed.path) is not None


def _allowed(method: str, url: str) -> bool:
    return usable(url) and (method in ("GET", "HEAD") or method == "POST" and post_allowed(url))


def usable(url: str) -> bool:
    return enabled() and eligible(url)


def gateway_only() -> bool:
    return os.environ.get("SKKU_SCHOOL_GATEWAY_ONLY") == "1"


def direct_dead() -> bool:
    """이번 실행에서 학교에 직접 연결이 안 된다고 본 상태(창구를 쓸 수 있을 때만 True)."""
    return enabled() and len(_down) >= DIRECT_DEAD_HOSTS


def stranded() -> bool:
    """직접 연결이 안 되는데 창구도 꺼졌다(시간·상한·고장). 학교 요청은 기다리지 않고 건너뛴다."""
    if gateway_only():
        return not enabled()
    return (_settings() is not None and not _direct_ok and len(_down) >= DIRECT_DEAD_HOSTS
            and not enabled())


def configured() -> bool:
    return _settings() is not None


def skip_direct(url: str) -> bool:
    return gateway_only() or direct_dead() or (urlsplit(url).hostname or "") in _down | _other_down


def note_direct_failure(url: str) -> None:
    (_down if _listing.get() else _other_down).add(urlsplit(url).hostname or "")


def note_direct_success(url: str = "") -> None:
    global _direct_ok
    _direct_ok = True
    _other_down.discard(urlsplit(url).hostname or "")
    if _listing.get() and len(_down) < DIRECT_DEAD_HOSTS:
        _down.clear()


def sign(method: str, url: str, headers: dict[str, str], body: bytes, *, key: str, secret: str,
         region: str, service: str, now: datetime) -> dict[str, str]:
    """AWS SigV4. 쿼리 없는 요청만. 돌려주는 값은 보낼 헤더 전부(host 제외)."""
    parsed = urlsplit(url)
    stamp = now.strftime("%Y%m%dT%H%M%SZ")
    sent = {**headers, "x-amz-date": stamp}
    signed = {name.lower(): value.strip() for name, value in {**sent, "host": parsed.netloc}.items()}
    names = ";".join(sorted(signed))
    canonical = "\n".join([
        method, parsed.path or "/", "",
        "".join(f"{name}:{signed[name]}\n" for name in sorted(signed)), names,
        hashlib.sha256(body).hexdigest(),
    ])
    scope = f"{stamp[:8]}/{region}/{service}/aws4_request"
    text = "\n".join(["AWS4-HMAC-SHA256", stamp, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    signing = f"AWS4{secret}".encode()
    for part in (stamp[:8], region, service, "aws4_request"):
        signing = hmac.new(signing, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(signing, text.encode(), hashlib.sha256).hexdigest()
    sent["authorization"] = (f"AWS4-HMAC-SHA256 Credential={key}/{scope}, "
                             f"SignedHeaders={names}, Signature={signature}")
    return sent


def _post(url: str, headers: dict[str, str], body: bytes) -> httpx.Response:
    return httpx.post(url, headers=headers, content=body, timeout=CALL_TIMEOUT, follow_redirects=False)


def call(method: str, url: str, headers: dict[str, str],
         content: bytes | None = None) -> httpx.Response | None:
    """창구로 보낸다. 막힌 출구라는 답만 다른 출구로 다시 보낸다.

    학교까지 갔으면 학교의 응답, 아니면 None(부른 쪽은 직접 연결 실패로 처리한다)."""
    global _exit_changes, _blocked_seen, _exhausted_warned, _pending_exits, _pending_other_exits
    settings = _settings()
    if settings is None or not _allowed(method, url) or not _take():
        return None
    canvas = urlsplit(url).hostname == CANVAS_HOST
    if not canvas:
        headers = {name: value for name, value in headers.items() if name.lower() != "authorization"}
    message = {"method": method, "url": url, "headers": headers}
    if method == "POST":
        message["body"] = base64.b64encode(content or b"").decode("ascii")
    host = urlsplit(url).hostname
    response, blocked, unsent = _exchange(settings, message, host)
    while blocked:
        _blocked_seen += 1
        # POST는 학교에 보내지 않았다는 답(unsent)일 때만 다시 보낸다.
        if method not in ("GET", "HEAD") and not unsent:
            break
        if _exit_changes >= MAX_EXIT_CHANGES or not _allowed(method, url) or _past_deadline():
            if not _exhausted_warned:
                _exhausted_warned = True
                LOGGER.warning("학교 창구 출구가 모두 막혔어요: %s", host)
            break
        if not _exit_allowed():
            break
        _hold(settings, _exit_changes + 1)
        if not _take():
            break
        _exit_changes += 1
        _pending_exits += 1
        _pending_other_exits += 0 if _listing.get() else 1
        flush()
        again, blocked_again, unsent = _exchange(settings, message, host)
        if again is None:
            break
        response, blocked = again, blocked_again
    if blocked and response is not None:
        response.extensions["school_blocked"] = True
    return response


def _invoke(settings: tuple[str, str, str, str | None], message: dict) -> httpx.Response:
    gateway, key, secret, token = settings
    body = json.dumps(message).encode()
    region = urlsplit(gateway).netloc.split(".")[2]
    base = {"content-type": "application/json", "accept-encoding": "identity",
            "x-amz-content-sha256": hashlib.sha256(body).hexdigest()}
    if token:
        base["x-amz-security-token"] = token
    return _post(gateway, sign("POST", gateway, base, body, key=key, secret=secret, region=region,
                               service="lambda", now=datetime.now(UTC)), body)


def _hold(settings: tuple[str, str, str, str | None], count: int) -> None:
    """학교로는 아무것도 보내지 않고 실행 환경을 잠깐 차지한다(길이는 Lambda가 정한다)."""
    def send():
        try:
            _invoke(settings, {"hold": 1})
        except Exception:   # 못 붙잡아도 다시 보내기는 한다. 문구에 주소가 섞일 수 있어 남기지 않는다
            pass

    alive = sum(thread.is_alive() for thread in _holds)
    for _ in range(min(count, MAX_HOLDS - alive)):
        if not _take():
            break
        thread = threading.Thread(target=send, daemon=True)
        thread.start()
        _holds.append(thread)
        _add_seconds(HOLD_CHARGE)
    time.sleep(HOLD_LEAD)


def _exchange(settings, message: dict, host: str) -> tuple[httpx.Response | None, bool, bool]:
    """창구에 한 번. (학교의 응답 또는 None, 막힌 출구, 학교에 안 보냄)."""
    global _failures, _spent, _other_spent
    method, canvas = message["method"], host == CANVAS_HOST
    blocked = unsent = False
    started = time.monotonic()
    reason = "transport"
    result = None
    try:
        reply = _invoke(settings, message)
        reason = f"http-{reply.status_code}"
        if reply.status_code == 200:
            reason = "bad-reply"
            data = reply.json()
            if "error" in data:
                reason = str(data["error"])[:20]
            elif canvas and data.get("canvas") != 1:
                # 옛 Lambda는 authorization과 link를 버린다. 그 401을 토큰 거절로, 첫 쪽을 전부로 믿지 않는다.
                reason = "old-gateway"
            else:
                status = int(data["status"])
                blocked = status == 503 and data.get("blocked") == 1
                unsent = blocked and data.get("unsent") == 1
                raw = base64.b64decode(data.pop("body"), validate=True)
                del reply   # JSON 원문과 base64 문자열을 더 들고 있지 않는다
                # Lambda(http.client)는 헤더를 latin-1로 읽는다. 바이트로 되돌려 넘긴다.
                pairs = [(str(k).encode("latin-1"), str(v).encode("latin-1")) for k, v in data["headers"]]
                if method == "HEAD":
                    raw = b""
                result = httpx.Response(status, headers=pairs, stream=httpx.ByteStream(raw))
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        pass
    finally:
        elapsed = time.monotonic() - started
        _spent += elapsed
        if not _listing.get():
            _other_spent += elapsed
        _add_seconds(elapsed)
    if result is not None:
        _failures = 0
        return bounded(result), blocked, unsent   # 위의 except 밖에서: 상한 초과는 TooLarge로 올린다
    if reason == "too-large":
        _failures = 0
        raise TooLarge("gateway response limit")
    if reason in SCHOOL_ERRORS:
        _failures = 0
    elif _listing.get():
        _failures += 1
    # 주소·쿼리·서명은 남기지 않는다.
    LOGGER.warning("학교 창구 실패: %s (%s)", host, reason)
    return None, False, False


class Transport(httpx.BaseTransport):
    """허용된 학교 요청을 전용 모드 또는 직접 연결 실패 시 서울 Lambda로 보낸다."""

    def __init__(self, direct: httpx.BaseTransport | None = None):
        self._direct = direct or httpx.HTTPTransport()

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        try:
            return self._route(request)
        except httpx.TransportError as exc:
            if _past_deadline():
                exc.via_gateway = True   # 마감 뒤에는 부른 쪽도 다시 시도하지 않는다(유닛 제한)
            raise

    def _route(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if not _allowed(request.method, url):
            if requires_gateway(url):
                error = httpx.ConnectError("school gateway unavailable", request=request)
                error.via_gateway = True
                raise error
            return self._direct.handle_request(request)
        headers = {name: request.headers[name] for name in FORWARD_HEADERS if name in request.headers}
        if skip_direct(url):
            error: Exception = httpx.ConnectTimeout("direct connection skipped", request=request)
        else:
            try:
                response = self._direct.handle_request(request)
            except (httpx.ConnectTimeout, httpx.ConnectError) as exc:
                note_direct_failure(url)
                error = exc
            else:
                note_direct_success(url)
                return response
        if _past_deadline():
            raise error   # 마감은 창구에만 건다. 직접 연결은 전과 같다
        content = request.read() if request.method == "POST" else None
        response = call(request.method, url, headers, content)
        if response is None:
            error.via_gateway = True   # 창구까지 실패했다. 부른 쪽은 다시 시도하지 않아도 된다
            raise error
        return response

    def close(self) -> None:
        self._direct.close()


def session_transport() -> Transport | None:
    """여러 주소를 다니는 로그인 세션용. 일반 모드에서 설정이 없으면 None."""
    return Transport() if gateway_only() or _settings() else None


def session_options() -> dict:
    """session_transport를 httpx.Client 인자로. 설정이 없으면 빈 값이라 전과 같다."""
    return {"transport": Transport()} if gateway_only() or _settings() else {}


def client_options(url: str) -> dict:
    """httpx.Client에 더할 인자. 창구를 안 쓰면 빈 값이라 전과 같다."""
    return {"transport": Transport()} if gateway_only() or usable(url) else {}
