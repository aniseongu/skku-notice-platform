"""학교(*.skku.edu) GET/HEAD와 로그인·아이캠퍼스 LTI 고정 POST만 보내는 서울 Lambda 창구. 표준 라이브러리만.

Function URL(AWS_IAM)이 서명을 확인한 요청만 여기까지 온다.
요청은 JSON {"method","url","headers","body"(POST만, base64)},
답은 늘 HTTP 200 JSON이다: {"status","headers","body"(base64)} 또는 {"error": 종류}.
로그에는 호스트, 상태, 크기, 시간만 남긴다
(경로·쿼리·쿠키·토큰·본문·아이디·비밀번호 없음).
Authorization 요청 헤더와 link 응답 헤더는 canvas.skku.edu에만 전달한다. 그 호스트의 답에는 "canvas": 1을 붙여
서버가 옛 창구(둘을 버린다)와 구분한다.
학교 정상 응답(503이 아닌 것)이 한 번도 없는 실행 환경이 본문 없는 503을 받으면 "blocked": 1을 붙이고,
BLOCK_RECHECK 동안 그 호스트로는(세 호스트가 그러면 어디로도) 보내지 않고 "unsent": 1인 503을 돌려준다.
{"hold": 1}은 학교로 아무것도 보내지 않고 HOLD_SECONDS 동안 이 환경을 차지해, 서버가 다시 보낸 요청이
다른 환경으로 가게 한다. Retry-After가 있는 503은 막힘이 아니다(학교가 기다리라고 한 것).
아이캠퍼스 연결은 남기지도 꺼내 쓰지도 않는다. 로그의 env는 환경마다 다른 임의 값이다.
"""

import base64
import http.client
import ipaddress
import json
import random
import re
import secrets
import socket
import ssl
import time
from urllib.parse import urlsplit

# base64(4/3)와 JSON 껍데기를 더해도 Function URL 응답 상한(6MB) 안에 든다.
MAX_BODY = 4 * 1024 * 1024
MAX_POST_BODY = 8 * 1024
# skku_login.py가 POST하는 곳만: 로그인 처리와 로그인 게시판(auth: skku-login)의 SSO proc.do.
LOGIN_HOST = "login.skku.edu"
LOGIN_PATH = "/loginAction"
BOARD_HOSTS = frozenset({"sce.skku.edu", "semi.skku.edu"})
BOARD_POST_PATH = r"(?:/[A-Za-z0-9_-]+)*/[A-Za-z0-9_]*[Pp]roc\.do"
# 아이캠퍼스(사용자 본인의 토큰으로 일정 읽기): learningx.py가 POST하는 LTI 양식만.
CANVAS_HOST = "canvas.skku.edu"
CANVAS_POST_PATH = r"/learningx/(?:lti(?:/[A-Za-z0-9_-]+)*|launch|sso)/?"
MAX_CANVAS_POST_BODY = 32 * 1024   # LTI 서명 양식은 로그인 양식보다 크다
# 학교 서버는 연결이 간헐적으로 안 된다(서울 실측: 81곳 중 1회차 23곳 시간 초과, 2회차 0곳).
# urllib3 Retry(connect=2, backoff_jitter)처럼 연결 단계만 지터를 두고 총 3번 시도한다.
CONNECT_TIMEOUT = 6
CONNECT_ATTEMPTS = 4
CONNECT_PAUSE = (0.2, 0.7)
READ_DEADLINE = 18
CAREER_DETAIL_DEADLINE = 30  # 인턴 상세 두 건의 첫 응답이 각각 21.12초(2026-12-31)
# 일반 연결과 읽기를 합친 상한. 새 연결 환경은 COLD_TOTAL 적용(함수 90초, 호출 측 100초).
TOTAL_DEADLINE = 43
REUSE_TIMEOUT = 6   # 남겨 둔 연결이 조용히 끊겼으면 여기서 포기하고 새로 연결한다
POOL_SIZE = 4
# 새 실행 환경에서는 학교까지의 첫 연결이 1분 가까이 안 되기도 한다(2026-12-26 실측 약 56초, 그 뒤 즉시).
COLD_TIMEOUT = 3
COLD_PAUSE = (0.1, 0.3)
COLD_BUDGET = 60
COLD_TOTAL = 82          # 첫 연결과 읽기를 합친 상한. 함수 제한 90초보다 짧게
COLD_COOLDOWN = 300      # 60초를 다 쓰고도 안 된 IP는 이만큼 짧게만 시도한다
_reached: set[str] = set()                # 이 실행 환경에서 연결에 성공한 IP
_cold_failed: dict[str, float] = {}
BLOCK_RECHECK = 600
HOLD_SECONDS = 2                          # 요청이 길이를 정하지 못한다
_ENV = secrets.token_hex(3)
_answered = False                         # 이 환경이 학교의 정상 응답을 받은 적 있다
_blocked: dict[str, float] = {}           # 본문 없는 503을 받은 호스트와 시각
REQUEST_HEADERS = frozenset({
    "user-agent", "accept", "accept-language", "range",
    "if-match", "if-none-match", "if-modified-since", "if-unmodified-since", "if-range",
    "cookie", "content-type", "referer", "origin",   # 로그인 세션. 대상은 어차피 *.skku.edu뿐이다
})
RESPONSE_HEADERS = frozenset({
    "content-type", "content-encoding", "content-length", "content-range", "content-disposition",
    "accept-ranges", "location", "retry-after", "etag", "last-modified",
    "set-cookie",
})


class Refused(Exception):
    """이유 종류 한 단어만 담는다."""


def _target(url: object) -> tuple[str, str]:
    if not isinstance(url, str) or len(url) > 2048 or not re.fullmatch(r"[\x21-\x7e]+", url) or "\\" in url:
        raise Refused("url")
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError as exc:
        raise Refused("url") from exc
    host = parsed.hostname or ""
    if (parsed.scheme != "https" or port not in (None, 443) or "@" in parsed.netloc
            or not re.fullmatch(r"(?:[a-z0-9-]+\.)*skku\.edu", host)):
        raise Refused("url")
    path = parsed.path or "/"
    return host, f"{path}?{parsed.query}" if parsed.query else path


def _post_allowed(host: str, target: str) -> bool:
    path = target.partition("?")[0]
    if host == CANVAS_HOST:
        return re.fullmatch(CANVAS_POST_PATH, path) is not None
    if host == LOGIN_HOST:
        return target == LOGIN_PATH
    return host in BOARD_HOSTS and re.fullmatch(BOARD_POST_PATH, path) is not None


def _address(host: str) -> str:
    try:
        addresses = sorted({entry[4][0] for entry in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)},
                           key=lambda a: (":" in a, a))   # Lambda는 기본으로 IPv4만 나간다
    except OSError as exc:
        raise Refused("connect") from exc
    for address in addresses:
        ip = ipaddress.ip_address(address)
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise Refused("private")
    if not addresses:
        raise Refused("connect")
    return addresses[0]


class _Connection(http.client.HTTPSConnection):
    """검사한 IP로만 붙고 인증서는 원래 이름으로 확인한다."""

    def __init__(self, host: str, address: str, timeout: float):
        super().__init__(host, 443, timeout=timeout, context=ssl.create_default_context())
        self._address = address

    def connect(self):
        raw = socket.create_connection((self._address, 443), timeout=self.timeout)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


# IP별 keep-alive 연결 하나. 이 실행 환경이 살아 있는 동안 다음 호출이 다시 쓴다.
_pool: dict[str, http.client.HTTPConnection] = {}


def _names(sock) -> tuple[str, ...]:
    """검증을 마친 상대 인증서의 DNS 이름."""
    cert = getattr(sock, "getpeercert", dict)() or {}
    return tuple(value for kind, value in cert.get("subjectAltName", ()) if kind == "DNS")


def _covers(names: tuple[str, ...], host: str) -> bool:
    parent = host.partition(".")[2]
    return any(name.lower() == host or name.lower() == f"*.{parent}" for name in names)


def _keep(address: str, connection: http.client.HTTPConnection) -> None:
    old = _pool.pop(address, None)
    if old is None and len(_pool) >= POOL_SIZE:
        old = _pool.pop(next(iter(_pool)))
    if old is not None and old is not connection:
        old.close()
    _pool[address] = connection


def _cold(address: str) -> bool:
    failed = _cold_failed.get(address)
    return address not in _reached and (failed is None or time.monotonic() - failed >= COLD_COOLDOWN)


def _connect(host: str, address: str, deadline: float) -> http.client.HTTPSConnection:
    cold = _cold(address)
    until = min(deadline, time.monotonic() + COLD_BUDGET) if cold else deadline
    attempt = 0
    while True:
        left = until - time.monotonic()
        if left <= 0:
            break
        started = time.monotonic()
        connection = _Connection(host, address, min(COLD_TIMEOUT if cold else CONNECT_TIMEOUT, left))
        try:
            connection.connect()
            _reached.add(address)
            _cold_failed.pop(address, None)
            return connection
        except ssl.SSLCertVerificationError as exc:
            raise Refused("tls") from exc
        except OSError:
            connection.close()
            attempt += 1
            if not cold and attempt == CONNECT_ATTEMPTS:
                break
            pause = random.uniform(*(COLD_PAUSE if cold else CONNECT_PAUSE))
            if cold:   # 거절이 바로 오면 연달아 두드리게 되므로 시도 시작 간격을 3초 이상으로 둔다
                pause = max(pause, COLD_TIMEOUT - (time.monotonic() - started))
            time.sleep(min(pause, max(0, until - time.monotonic())))
    if cold:
        _cold_failed[address] = time.monotonic()
    raise Refused("connect")


def _live_blocks() -> set[str]:
    now = time.monotonic()
    return set() if _answered else {h for h, at in _blocked.items() if now - at < BLOCK_RECHECK}


def _judge(host: str, method: str, result: dict) -> dict:
    """학교의 답으로 이 출구가 막혔는지 본다."""
    global _answered
    if result["status"] != 503:
        _answered = True
        _blocked.clear()
    elif not _answered and not result["body"]:
        headers = {k.lower(): v for k, v in result["headers"]}
        if "retry-after" in headers or method == "HEAD" and headers.get("content-length", "0") != "0":
            return result
        _blocked[host] = time.monotonic()
        result["blocked"] = 1
    return result


def fetch(method: str, url: str, headers: dict, payload: bytes | None = None) -> dict:
    """리디렉션은 따라가지 않고 3xx를 그대로 돌려준다.

    다시 시도하는 것은 아무것도 보내기 전의 연결 단계뿐이다. 요청(비밀번호 POST 포함)은 한 번만 보낸다."""
    if method not in ("GET", "HEAD", "POST"):
        raise Refused("method")
    host, target = _target(url)
    if method == "POST":
        if not _post_allowed(host, target):
            raise Refused("post-url")
        limit = MAX_CANVAS_POST_BODY if host == CANVAS_HOST else MAX_POST_BODY
        if payload is None or len(payload) > limit:
            raise Refused("post-body")
    else:
        payload = None
    live = _live_blocks()
    if host in live or len(live) >= 3:
        return {**({"canvas": 1} if host == CANVAS_HOST else {}),
                "status": 503, "headers": [], "body": "", "blocked": 1, "unsent": 1}
    # 재사용한 연결은 처음 연 이름을 기억하므로 Host는 늘 이번 대상으로 적는다.
    sent = {"Host": host, "Accept-Encoding": "identity"}
    for name, value in headers.items():
        allowed = name.lower() in REQUEST_HEADERS if isinstance(name, str) else False
        if (isinstance(name, str) and (allowed or name.lower() == "authorization" and host == CANVAS_HOST)
                and isinstance(value, str) and re.fullmatch(r"[\x20-\x7e]{0,8192}", value)):
            sent[name] = value
    address = _address(host)   # 재사용할 때도 요청마다 풀어 공인 IP인지 본다
    total = time.monotonic() + (COLD_TOTAL if _cold(address) else TOTAL_DEADLINE)
    if method != "POST" and host != CANVAS_HOST:   # 다른 이름으로 연 연결에 토큰을 싣지 않는다
        connection = _pool.pop(address, None)
        if connection is not None:
            if connection.sock is not None and _covers(_names(connection.sock), host):
                result = _send(connection, address, method, target, None, sent, total, reused=True)
                if result is not None:
                    return _judge(host, method, result)
            else:
                _keep(address, connection)
    connection = _connect(host, address, total)
    return _judge(host, method, _send(connection, address, method, target, payload, sent, total,
                                      reused=False))


def _send(connection, address: str, method: str, target: str, payload: bytes | None, sent: dict,
          total: float, *, reused: bool) -> dict | None:
    """한 연결로 한 번 보낸다. 재사용한 연결이 죽었거나 421이면 None(GET/HEAD를 새 연결로 다시)."""
    keep = answered = False
    try:
        career_detail = (method == "GET" and sent["Host"] == "job.skku.edu"
                         and target.partition("?")[0] == "/Recruit/RecruitView.aspx")
        read_limit = CAREER_DETAIL_DEADLINE if career_detail else READ_DEADLINE
        deadline = min(total, time.monotonic() + read_limit)
        sock = connection.sock
        first = REUSE_TIMEOUT if reused and not career_detail else read_limit   # 응답 머리를 기다리는 시간
        sock.settimeout(max(0.1, min(first, deadline - time.monotonic())))
        connection.request(method, target, body=payload, headers=sent)
        response = connection.getresponse()
        answered = True
        if reused and response.status == 421:
            return None
        length = response.getheader("Content-Length", "")
        if method != "HEAD" and length.isdigit() and int(length) > MAX_BODY:
            raise Refused("too-large")
        body = bytearray()
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise Refused("timeout")
            if sock.fileno() >= 0:
                sock.settimeout(left)
            chunk = response.read1(64 * 1024)
            if not chunk:
                break
            body.extend(chunk)
            if len(body) > MAX_BODY:
                raise Refused("too-large")
        if method == "HEAD":
            response.close()
        elif length.isdigit() and len(body) < int(length):
            raise Refused("truncated")
        # 끝까지 읽었고 서버가 닫겠다고 하지 않은 GET/HEAD 연결만 남긴다.
        # 아이캠퍼스 연결은 남기지 않는다(같은 IP·인증서를 쓰는 다른 호스트와 섞이지 않게).
        canvas = sent["Host"] == CANVAS_HOST
        keep = method != "POST" and not canvas and not response.will_close and response.isclosed()
        allowed = RESPONSE_HEADERS | {"link"} if canvas else RESPONSE_HEADERS
        return {
            **({"canvas": 1} if canvas else {}),
            "status": response.status,
            # 같은 이름의 Set-Cookie 여러 개를 받은 순서대로 그대로 돌려준다.
            "headers": [[k, v] for k, v in response.getheaders() if k.lower() in allowed],
            "body": base64.b64encode(bytes(body)).decode("ascii"),
        }
    except (OSError, http.client.HTTPException) as exc:
        if reused and not answered and not (career_detail and isinstance(exc, TimeoutError)):
            return None
        raise Refused("timeout" if isinstance(exc, TimeoutError) else "read") from exc
    finally:
        if keep:
            _keep(address, connection)
        else:
            connection.close()


def handler(event, context):
    started = time.monotonic()
    host, size, blocked = "-", 0, 0
    try:
        raw = event.get("body") or ""
        if event.get("isBase64Encoded"):
            raw = base64.b64decode(raw)
        request = json.loads(raw)
        if request.get("hold"):
            blocked = int(bool(_live_blocks()))
            time.sleep(HOLD_SECONDS)
            print(f"gateway host=- status=hold bytes=0 ms={int((time.monotonic() - started) * 1000)} "
                  f"env={_ENV} blocked={blocked}")
            return {"statusCode": 200, "headers": {"content-type": "application/json"},
                    "body": json.dumps({"held": 1})}
        headers = request.get("headers") or {}
        host, _ = _target(request.get("url"))
        payload = request.get("body")
        if payload is not None:
            payload = base64.b64decode(payload)
        result = fetch(request.get("method"), request["url"], headers, payload)
        status, size = result["status"], len(result["body"]) * 3 // 4
        blocked = result.get("blocked", 0)
    except Refused as exc:
        result = {"error": str(exc)}
        status = str(exc)
    except Exception as exc:   # 예외 문구에는 주소가 섞일 수 있어 종류만 남긴다
        result = {"error": "internal"}
        status = type(exc).__name__
    print(f"gateway host={host} status={status} bytes={size} ms={int((time.monotonic() - started) * 1000)} "
          f"env={_ENV} blocked={blocked}")
    return {"statusCode": 200, "headers": {"content-type": "application/json"}, "body": json.dumps(result)}
