"""학교 창구: 직접 연결이 안 될 때만 쓰는지, Lambda가 거절할 것을 거절하는지. 실제 요청은 없다."""
import base64
import gzip
import importlib.util
import json
import socket
import ssl
import tracemalloc
import zlib
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest

from skku_notice import board_probe, fetch, ocr_collection, school_gateway, school_rest, skku_login
from skku_notice import scheduled_collection as job

URL = "https://cse.skku.edu/notice.do?mode=list"
OTHER = "https://sw.skku.edu/notice.do"
GATEWAY = "https://abc123.lambda-url.ap-northeast-2.on.aws/"

spec = importlib.util.spec_from_file_location(
    "gateway_app", Path(__file__).parents[1] / "infra/aws/school-gateway/src/app.py")
app = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)


@pytest.fixture(autouse=True)
def clean(monkeypatch, tmp_path):
    monkeypatch.setattr(school_gateway, "STATE_PATH", tmp_path / "gateway.json")
    monkeypatch.setattr(school_gateway, "_pending", 0)
    for name in ("SCHOOL_GATEWAY_URL", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    school_rest.reset()
    monkeypatch.setattr(fetch.time, "sleep", lambda _: None)
    monkeypatch.setattr(fetch, "_validate_notice_url", lambda *_, **__: None)
    monkeypatch.setattr(fetch, "_login_session_for", lambda _: None)


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setenv("SCHOOL_GATEWAY_URL", GATEWAY)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "secret")


class Net:
    """직접 연결과 창구를 대신한다."""

    def __init__(self, monkeypatch, direct="timeout", reply=None):
        self.direct, self.calls = [], []
        self.reply = reply or {"status": 200, "body": b"<html>ok</html>", "headers": []}

        def send(_, request):
            self.direct.append(str(request.url))
            if direct == "timeout":
                raise httpx.ConnectTimeout("blocked", request=request)
            return httpx.Response(200, content=b"direct")

        def post(url, headers, body):
            assert url == GATEWAY and headers["authorization"].startswith("AWS4-HMAC-SHA256 Credential=")
            self.calls.append(json.loads(body))
            if isinstance(self.reply, int):
                return httpx.Response(self.reply, json={"Message": "Forbidden"})
            if "error" in self.reply:
                return httpx.Response(200, json=self.reply)
            body = base64.b64encode(self.reply["body"]).decode()
            return httpx.Response(200, json={**self.reply, "body": body})

        monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)
        monkeypatch.setattr(school_gateway, "_post", post)


def get(url=URL):
    return fetch.fetch_list(url, "agent", 20)


def test_sigv4_matches_the_published_aws_vector():
    headers = school_gateway.sign(
        "GET", "https://example.amazonaws.com/", {}, b"", key="AKIDEXAMPLE",
        secret="wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region="us-east-1", service="service",
        now=datetime(2015, 8, 30, 12, 36, tzinfo=UTC))
    assert headers["authorization"].endswith(
        "SignedHeaders=host;x-amz-date, "
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31")


def test_without_env_nothing_changes(monkeypatch):
    assert school_gateway.client_options(URL) == {}
    net = Net(monkeypatch)
    with pytest.raises(fetch.FetchError):
        get()
    assert len(net.direct) == 2 and net.calls == []


def test_direct_success_never_calls_the_gateway(monkeypatch, configured):
    net = Net(monkeypatch, direct="ok")
    assert get() == "direct"
    assert net.calls == [] and not school_gateway.direct_dead()


def test_gateway_after_direct_failure_without_rest(monkeypatch, configured):
    net = Net(monkeypatch)
    assert get() == "<html>ok</html>"
    assert net.calls[0]["url"] == URL and net.calls[0]["headers"]["user-agent"] == "agent"
    assert "cookie" not in net.calls[0]["headers"]
    assert get() == "<html>ok</html>"          # 같은 호스트는 바로 창구
    assert len(net.direct) == 1
    get(OTHER)
    get("https://math.skku.edu/notice.do")     # 두 호스트가 안 됐으니 직접 연결은 더 안 한다
    assert len(net.direct) == 2 and school_gateway.direct_dead()
    assert school_rest.resting_hosts() == []


def test_school_unreachable_from_gateway_rests_as_before(monkeypatch, configured):
    net = Net(monkeypatch, reply={"error": "connect"})
    for url in (URL, URL):
        with pytest.raises(fetch.FetchError):
            get(url)
    assert len(net.calls) == 2                 # 목록당 창구 한 번(창구 안에서 세 번 해 본다)
    assert school_rest.resting(URL) and school_gateway.enabled()


def test_broken_gateway_is_turned_off_for_the_run(monkeypatch, configured):
    net = Net(monkeypatch, reply=403)
    for host in ("a", "b", "c", "d"):
        with pytest.raises(fetch.FetchError):
            get(f"https://{host}.skku.edu/notice.do")
    assert len(net.calls) == school_gateway.MAX_FAILURES
    assert not school_gateway.enabled()
    school_rest.reset()
    assert school_gateway.enabled()


def test_school_429_through_gateway_rests(monkeypatch, configured):
    Net(monkeypatch, reply={"status": 429, "body": b"", "headers": [["Retry-After", "120"]]})
    with pytest.raises(fetch.BlockedError):
        get()
    assert school_rest.resting(URL)


def test_other_posts_and_non_school_stay_direct(monkeypatch, configured):
    net = Net(monkeypatch)
    for method, url in (("POST", "https://cse.skku.edu/cse/proc.do"), ("POST", "https://sce.skku.edu/notice.do"),
                        ("POST", "https://login.skku.edu/other"), ("DELETE", "https://sce.skku.edu/x"),
                        ("GET", "https://linkareer.com/x"), ("GET", "http://cse.skku.edu/")):
        transport = school_gateway.Transport()
        with httpx.Client(transport=transport) as client, pytest.raises(httpx.ConnectTimeout):
            client.request(method, url)
    assert net.calls == []


PASSWORD = "p@ss-very-secret"


def login_net(monkeypatch, tmp_path, *, gateway_down=False):
    """직접 연결은 모두 막혀 있고 창구 뒤의 학교를 흉내 낸다."""
    monkeypatch.setenv("SKKU_ID", "student-id")
    monkeypatch.setenv("SKKU_PW", PASSWORD)
    monkeypatch.setattr(skku_login, "STATE_PATH", tmp_path / "login.json")
    monkeypatch.setattr(skku_login, "_school_host", lambda _: True)
    skku_login.reset()
    board, seen = "https://sce.skku.edu/sce/notice.do", []

    def send(_, request):
        raise httpx.ConnectTimeout("blocked", request=request)

    def post(url, headers, body):
        message = json.loads(body)
        seen.append(message)
        target, cookie = message["url"], message["headers"].get("cookie", "")
        status, pairs, content = 200, [], b"<html>board</html>"
        if target == board and "pToken=tok" not in cookie:
            status, pairs = 302, [["Location", "https://login.skku.edu/?r=1"]]
        elif target == "https://login.skku.edu/loginAction":
            if gateway_down:
                raise httpx.ReadTimeout(f"sent {message['body']}")
            pairs = [["Set-Cookie", "pToken=tok; Path=/"], ["Set-Cookie", "pToken=; Path=/"]]
            content = json.dumps({"returnCode": "success",
                                  "returnUrl": "https://sce.skku.edu/_custom/sso/proc.do"}).encode()
        return httpx.Response(200, json={"status": status, "headers": pairs,
                                         "body": base64.b64encode(content).decode()})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)
    monkeypatch.setattr(school_gateway, "_post", post)
    return board, seen


def test_login_works_through_the_gateway_without_leaking(monkeypatch, configured, tmp_path, caplog):
    board, seen = login_net(monkeypatch, tmp_path)
    caplog.set_level("DEBUG")
    assert skku_login.Session().get(board) == "<html>board</html>"
    posts = [m for m in seen if m["method"] == "POST"]
    assert [m["url"] for m in posts] == [
        "https://login.skku.edu/loginAction", "https://sce.skku.edu/_custom/sso/proc.do"]
    assert json.loads(base64.b64decode(posts[0]["body"]))["userid"] == "student-id"
    assert posts[1]["headers"]["content-type"] == "application/x-www-form-urlencoded"
    assert "pToken=tok" in posts[1]["headers"]["cookie"]   # 값 있는 첫 쿠키가 남는다
    encoded = base64.b64encode(PASSWORD.encode()).decode()
    for secret in (PASSWORD, encoded, "pToken=tok", "student-id"):
        assert secret not in caplog.text


def test_password_post_is_sent_once_and_backoff_stays(monkeypatch, configured, tmp_path, caplog):
    board, seen = login_net(monkeypatch, tmp_path, gateway_down=True)
    caplog.set_level("DEBUG")
    with pytest.raises(fetch.FetchError) as error:
        skku_login.Session().get(board)
    assert [m["method"] for m in seen].count("POST") == 1
    assert skku_login._backoff_until() > 0
    encoded = base64.b64encode(PASSWORD.encode()).decode()
    assert encoded not in caplog.text + str(error.value) and PASSWORD not in caplog.text + str(error.value)


def test_daily_limit_stops_the_gateway_across_runs(monkeypatch, configured, caplog):
    monkeypatch.setenv("SCHOOL_GATEWAY_DAILY_LIMIT", "2")
    net = Net(monkeypatch)
    get()
    get()
    school_rest.reset()            # 다음 실행도 상태 파일의 수를 이어 센다
    with pytest.raises(fetch.FetchError):
        get()
    assert len(net.calls) == 2 and not school_gateway.enabled()
    assert "하루 상한" in caplog.text
    school_gateway.STATE_PATH.write_text(json.dumps({"day": "2000-01-01", "count": 99}))
    school_rest.reset()
    assert school_gateway.enabled()


def test_detail_and_image_use_the_gateway(monkeypatch, configured):
    net = Net(monkeypatch, reply={"status": 200, "body": b"\x89PNG\r\n\x1a\n" + b"0" * 9,
                                  "headers": [["Content-Type", "image/png"]]})
    monkeypatch.setattr(fetch, "_source_hosts", set)
    monkeypatch.setattr(fetch, "_external_source_hosts", set)
    image = fetch.fetch_image("https://cse.skku.edu/a.png", "agent")
    assert image.mime_type == "image/png" and len(image.data) == 17
    assert fetch.fetch_detail("https://cse.skku.edu/v.do", "agent", 20)
    assert len(net.calls) == 2


def test_oversized_image_reports_its_own_reason(monkeypatch, configured):
    Net(monkeypatch, reply={"error": "too-large"})
    monkeypatch.setattr(fetch, "_source_hosts", set)
    monkeypatch.setattr(fetch, "_external_source_hosts", set)
    reasons = []
    assert fetch.fetch_image("https://cse.skku.edu/a.png", "agent", failure=reasons) is None
    assert reasons == ["gateway-too-large"]


def test_board_probe_falls_back_to_the_gateway(monkeypatch, configured):
    net = Net(monkeypatch)
    monkeypatch.setattr(board_probe, "_public_addresses", lambda _: ["1.1.1.1"])

    def refuse(*_, **__):
        raise TimeoutError

    monkeypatch.setattr(board_probe.socket, "create_connection", refuse)
    assert board_probe._get("cse.skku.edu", "/notice.do") == "<html>ok</html>"
    assert net.calls[0]["headers"]["user-agent"] == board_probe.AGENT


# --- Lambda ---

def invoke(url, method="GET", headers=None, body=None):
    message = {"method": method, "url": url, "headers": headers or {}}
    if body is not None:
        message["body"] = base64.b64encode(body).decode()
    reply = app.handler({"body": json.dumps(message)}, None)
    assert reply["statusCode"] == 200
    return json.loads(reply["body"])


@pytest.fixture
def public(monkeypatch):
    monkeypatch.setattr(app.socket, "getaddrinfo", lambda *_, **__: [(2, 1, 6, "", ("115.145.129.1", 443))])
    monkeypatch.setattr(app.time, "sleep", lambda _: None)
    monkeypatch.setattr(app, "_pool", {})
    monkeypatch.setattr(app, "_reached", set())
    monkeypatch.setattr(app, "_cold_failed", {})
    monkeypatch.setattr(app, "_answered", False)
    monkeypatch.setattr(app, "_blocked", {})


@pytest.mark.parametrize("url", [
    "http://cse.skku.edu/", "https://cse.skku.edu:8443/", "https://skku.edu.evil.com/", "https://evilskku.edu/",
    "https://a@cse.skku.edu/", "https://127.0.0.1/", "https://cse.skku.edu/\r\nX: y", "https://cse.skku.edu\\@x/",
])
def test_lambda_rejects_other_addresses(public, url):
    assert invoke(url) == {"error": "url"}


def test_lambda_rejects_other_posts_and_private_addresses(public, monkeypatch):
    assert invoke(URL, "PUT") == {"error": "method"}
    for url in (URL, "https://login.skku.edu/loginAction?x=1", "https://cse.skku.edu/a/proc.do",
                "https://sce.skku.edu/a/../proc.do"):
        assert invoke(url, "POST", body=b"a") == {"error": "post-url"}
    assert invoke("https://login.skku.edu/loginAction", "POST", body=b"a" * 9000) == {"error": "post-body"}
    monkeypatch.setattr(app.socket, "getaddrinfo", lambda *_, **__: [(2, 1, 6, "", ("10.0.0.1", 443))])
    assert invoke(URL) == {"error": "private"}


def test_lambda_connects_four_times_and_logs_no_query(public, monkeypatch, capsys):
    attempts = []

    def refuse(*_, **kwargs):
        attempts.append(kwargs["timeout"])
        raise TimeoutError

    app._reached.add("115.145.129.1")   # 붙어 본 적 있는 실행 환경
    monkeypatch.setattr(app.socket, "create_connection", refuse)
    assert invoke("https://cse.skku.edu/x?token=abc") == {"error": "connect"}
    assert attempts == [6, 6, 6, 6]
    out = capsys.readouterr().out
    assert "host=cse.skku.edu" in out and "token" not in out


def test_lambda_does_not_retry_certificate_errors(public, monkeypatch):
    attempts = []

    def bad(self):
        attempts.append(1)
        raise ssl.SSLCertVerificationError

    monkeypatch.setattr(app._Connection, "connect", bad)
    assert invoke(URL) == {"error": "tls"} and len(attempts) == 1


def serve(monkeypatch, raw: bytes):
    """소켓 한 쌍으로 학교 서버의 답을 흉내 낸다."""
    ours, theirs = socket.socketpair()
    theirs.sendall(raw)
    theirs.shutdown(socket.SHUT_WR)
    monkeypatch.setattr(app, "_connect", lambda *_: connection)
    connection = app.http.client.HTTPConnection("cse.skku.edu")
    connection.sock = ours
    return theirs


def test_lambda_returns_redirect_and_allowed_headers_only(public, monkeypatch):
    peer = serve(monkeypatch, b"HTTP/1.1 302 Found\r\nLocation: https://login.skku.edu/\r\n"
                              b"Set-Cookie: a=b\r\nContent-Length: 0\r\n\r\n")
    result = invoke(URL, headers={"Cookie": "a=b", "User-Agent": "agent", "X-Other": "1"})
    assert result["status"] == 302
    assert dict(result["headers"]) == {
        "Location": "https://login.skku.edu/", "Set-Cookie": "a=b", "Content-Length": "0"}
    sent = peer.recv(4096)
    assert sent.startswith(b"GET /notice.do?mode=list ") and b"agent" in sent
    assert b"Cookie: a=b" in sent and b"X-Other" not in sent


@pytest.mark.parametrize("head", [b"Content-Length: 5000000\r\n", b""])
def test_lambda_size_limit(public, monkeypatch, head):
    monkeypatch.setattr(app, "MAX_BODY", 10)
    _peer = serve(monkeypatch, b"HTTP/1.1 200 OK\r\n" + head + b"\r\n" + b"x" * 11)
    assert invoke(URL) == {"error": "too-large"}


def test_lambda_login_post_keeps_cookie_order_and_logs_no_secret(public, monkeypatch, capsys):
    peer = serve(monkeypatch, b"HTTP/1.1 200 OK\r\nSet-Cookie: pToken=tok\r\nSet-Cookie: pToken=\r\n"
                              b"Content-Length: 2\r\n\r\nok")
    result = invoke("https://login.skku.edu/loginAction", "POST",
                    {"Content-Type": "application/json", "Cookie": "c=secretcookie"}, b"secretpassword")
    assert result["headers"][:2] == [["Set-Cookie", "pToken=tok"], ["Set-Cookie", "pToken="]]
    sent = b""
    while b"secretpassword" not in sent:
        sent += peer.recv(4096)
    out = capsys.readouterr().out
    assert "secret" not in out and "tok" not in out and "loginAction" not in out


def test_lambda_broken_input_logs_no_content(capsys):
    reply = app.handler({"body": "secretpassword{"}, None)
    assert "secret" not in reply["body"] + capsys.readouterr().out


# --- 자동 정지 ---

stopper_spec = importlib.util.spec_from_file_location(
    "gateway_stopper", Path(__file__).parents[1] / "infra/aws/school-gateway/stopper/index.py")
stopper = importlib.util.module_from_spec(stopper_spec)
stopper_spec.loader.exec_module(stopper)


class Aws:
    def __init__(self, calls=0, duration_ms=0):
        self.values = {"Invocations": calls, "Duration": duration_ms}
        self.concurrency, self.mail = None, []

    def get_metric_statistics(self, **kwargs):
        assert kwargs["StartTime"].day == 1
        return {"Datapoints": [{"Sum": self.values[kwargs["MetricName"]]}]}

    def get_function_concurrency(self, **_):
        return {} if self.concurrency is None else {"ReservedConcurrentExecutions": self.concurrency}

    def put_function_concurrency(self, **kwargs):
        self.concurrency = kwargs["ReservedConcurrentExecutions"]
        return {"ReservedConcurrentExecutions": self.concurrency}

    def publish(self, **kwargs):
        self.mail.append(kwargs["Subject"])


@pytest.fixture
def stop(monkeypatch):
    for name, value in (("GATEWAY_FUNCTION", "gw"), ("NOTICE_TOPIC", "t"), ("MEMORY_GB", "0.25"),
                        ("MAX_CALLS", "500000"), ("MAX_GB_SECONDS", "200000")):
        monkeypatch.setenv(name, value)

    def run(aws, event):
        monkeypatch.setattr(stopper, "_client", lambda _: aws)
        stopper.lambda_handler(event, None)
        return aws

    return run


@pytest.mark.parametrize("aws,stopped", [
    (Aws(calls=499_999, duration_ms=799_000_000), False),
    (Aws(calls=500_000), True), (Aws(duration_ms=800_000_000), True),
])
def test_stopper_monthly_limits(stop, aws, stopped):
    stop(aws, {"source": "aws.events"})
    assert (aws.concurrency == 0) is stopped and len(aws.mail) == int(stopped)


def test_stopper_stops_on_alarm_or_budget_and_mails_once(stop):
    aws = stop(Aws(), {"Records": [{"EventSource": "aws:sns"}]})
    stop(aws, {"Records": [{"EventSource": "aws:sns"}]})
    assert aws.concurrency == 0 and len(aws.mail) == 1


# --- 압축 폭탄 ---

def packed(encoding):
    data = b"0" * 1_000_000
    if encoding == "gzip":
        return gzip.compress(data)
    if encoding == "deflate":
        return zlib.compress(data)
    raw = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    return raw.compress(data) + raw.flush()


@pytest.mark.parametrize("encoding,kind", [("gzip", "gzip"), ("deflate", "deflate"), ("deflate", "raw")])
def test_direct_school_responses_are_bounded_after_decoding(monkeypatch, encoding, kind):
    body, asked = packed(kind), []

    def send(_, request):
        asked.append(request.headers["accept-encoding"])
        return httpx.Response(200, headers={"Content-Encoding": encoding}, stream=httpx.ByteStream(body))

    monkeypatch.setattr(school_gateway, "_send", send)
    assert len(httpx.get("https://cse.skku.edu/a").content) == 1_000_000
    monkeypatch.setattr(school_gateway, "MAX_DECODED", 100_000)
    assert len(body) < 100_000
    with pytest.raises(school_gateway.TooLarge):
        httpx.get("https://cse.skku.edu/a")
    with pytest.raises(fetch.FetchError):
        fetch.fetch_detail("https://cse.skku.edu/a", "agent", 2)
    with pytest.raises(fetch.FetchError):
        get()
    assert asked[0] == "gzip, deflate"


def test_unknown_encoding_is_refused_and_supabase_is_untouched(monkeypatch):
    def send(_, request):
        return httpx.Response(200, headers={"Content-Encoding": "br"}, stream=httpx.ByteStream(b"x"))

    monkeypatch.setattr(school_gateway, "_send", send)
    with pytest.raises(school_gateway.TooLarge):
        httpx.get("https://cse.skku.edu/a")
    with httpx.Client() as client, client.stream("GET", "https://x.supabase.co/a") as response:
        assert response.headers["content-encoding"] == "br"


def test_gateway_reply_is_bounded_after_decoding(monkeypatch, configured):
    Net(monkeypatch, reply={"status": 200, "body": packed("gzip"), "headers": [["Content-Encoding", "gzip"]]})
    monkeypatch.setattr(school_gateway, "MAX_DECODED", 100_000)
    with pytest.raises(school_gateway.TooLarge):
        school_gateway.call("GET", URL, {})
    monkeypatch.setattr(board_probe, "_public_addresses", lambda _: ["1.1.1.1"])
    for host in ("cse.skku.edu", "sw.skku.edu"):
        school_gateway.note_direct_failure(f"https://{host}/")
    with pytest.raises(board_probe.BoardProbeError, match="too large"):
        board_probe._get("cse.skku.edu", "/notice.do")


# --- 반대 검토 ---

def test_non_ascii_response_headers_do_not_break_the_gateway(monkeypatch, configured):
    name = 'attachment; filename="한글.hwp"'.encode().decode("latin-1")   # Lambda가 latin-1로 읽은 값
    Net(monkeypatch, reply={"status": 200, "body": b"x", "headers": [["Content-Disposition", name]]})
    response = school_gateway.call("GET", URL, {})
    assert response.headers.raw[0][1] == name.encode("latin-1") and school_gateway.enabled()


def test_stranded_school_fails_fast_when_gateway_is_off(monkeypatch, configured):
    net = Net(monkeypatch)
    with school_gateway.board_list():
        for url in (URL, OTHER):
            school_gateway.note_direct_failure(url)
    monkeypatch.setenv("SCHOOL_GATEWAY_DAILY_LIMIT", "0")
    with pytest.raises(fetch.RestingError):
        get("https://math.skku.edu/notice.do")
    with pytest.raises(fetch.FetchError):
        fetch.fetch_detail("https://math.skku.edu/v.do", "agent", 2)
    assert net.direct == [] and net.calls == []
    assert school_rest.SCHOOL_WIDE in school_rest.resting_hosts()
    assert not school_rest.resting("https://linkareer.com/")


def test_start_order_rotates_only_when_gateway_is_configured(monkeypatch):
    sources = list(range(40))
    now = datetime(2026, 12, 26, 12, tzinfo=UTC)
    assert job.rotated(sources, now) == sources
    monkeypatch.setenv("SCHOOL_GATEWAY_URL", GATEWAY)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "a")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "b")
    later = now.replace(hour=13)   # 수집은 1시간마다 돈다
    assert sorted(job.rotated(sources, now)) == sources
    assert job.rotated(sources, now) != job.rotated(sources, later)


def test_too_large_for_gateway_waits_without_failure(monkeypatch):
    writes = []

    class Store:
        def __getattr__(self, name):
            return lambda *a, **k: writes.append(name)

        def candidate(self, *_, **__):
            return {"notice_id": "cse-notice/1", "image_url": "https://cse.skku.edu/a.png",
                    "status": "pending", "last_attempt_at": None}

        def current_image(self, *_):
            return True

    def too_large(*_, failure, **__):
        failure.append("gateway-too-large")

    monkeypatch.setattr(ocr_collection, "fetch_image", too_large)
    monkeypatch.setattr(ocr_collection, "allowed_image_url", lambda *_, **__: True)
    monkeypatch.setattr(ocr_collection, "image_resting", lambda _: False)
    stats = {"fetch_attempted": 0, "fetch_failed": 0}
    result = ocr_collection.run_one(Store(), "agent", datetime(2026, 12, 26, tzinfo=UTC), discover=False,
                                    fetch_stats=stats)
    assert result == "postponed" and stats == {"fetch_attempted": 0, "fetch_failed": 0}
    assert not {"mark", "skip_permanently", "defer_attempt"} & set(writes)


def test_usage_file_is_written_in_batches(monkeypatch, configured):
    Net(monkeypatch)
    for _ in range(school_gateway.FLUSH_EVERY - 1):
        school_gateway.call("GET", URL, {})
    assert not school_gateway.STATE_PATH.exists()
    school_gateway.call("GET", URL, {})
    assert json.loads(school_gateway.STATE_PATH.read_text())["count"] == school_gateway.FLUSH_EVERY


@pytest.mark.parametrize("body,encoding", [(b"x" * 4 * 1024 * 1024, ""), (b"0" * 64 * 1024 * 1024, "gzip")])
def test_peak_memory_is_bounded(monkeypatch, configured, body, encoding):
    raw = gzip.compress(body) if encoding else body
    envelope = json.dumps({"status": 200, "headers": [["Content-Encoding", encoding]] if encoding else [],
                           "body": base64.b64encode(raw).decode()}).encode()
    del body, raw
    monkeypatch.setattr(school_gateway, "_post", lambda *_: httpx.Response(200, content=bytes(envelope)))
    tracemalloc.start()
    try:
        if encoding:
            with pytest.raises(school_gateway.TooLarge):
                school_gateway.call("GET", URL, {})
        else:
            assert len(school_gateway.call("GET", URL, {}).read()) == 4 * 1024 * 1024
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    print(f"peak={peak / 1024 / 1024:.1f}MiB")
    assert peak < 32 * 1024 * 1024


# --- 신뢰할 수 없는 요청은 전역 차단 장치를 움직이지 못한다 ---

def test_untrusted_direct_failures_stay_on_their_host(monkeypatch, configured):
    Net(monkeypatch)
    for url in (URL, OTHER, "https://evil.skku.edu/x"):
        school_gateway.note_direct_failure(url)
    assert school_gateway.skip_direct(URL) and not school_gateway.skip_direct("https://math.skku.edu/a")
    monkeypatch.setenv("SCHOOL_GATEWAY_DAILY_LIMIT", "0")
    assert not school_gateway.stranded() and not school_rest.resting("https://math.skku.edu/a")


def test_untrusted_gateway_failures_do_not_disable_it(monkeypatch, configured):
    Net(monkeypatch, reply={"error": "boom"})
    for _ in range(school_gateway.MAX_FAILURES + 2):
        assert school_gateway.call("GET", URL, {}) is None
    assert school_gateway.enabled()
    with school_gateway.board_list():
        for _ in range(school_gateway.MAX_FAILURES):
            school_gateway.call("GET", URL, {})
    assert not school_gateway.enabled()


def test_untrusted_requests_only_get_half_of_the_daily_limit(monkeypatch, configured):
    net = Net(monkeypatch)
    monkeypatch.setenv("SCHOOL_GATEWAY_DAILY_LIMIT", "10")
    for _ in range(20):
        school_gateway.call("GET", URL, {})
    assert len(net.calls) == 5
    with school_gateway.board_list():
        for _ in range(20):
            school_gateway.call("GET", URL, {})
    assert len(net.calls) == 10


def test_untrusted_requests_only_get_half_of_the_time_budget(monkeypatch, configured):
    Net(monkeypatch)
    clock = iter(range(0, 100_000, 100))
    monkeypatch.setattr(school_gateway.time, "monotonic", lambda: next(clock))
    for _ in range(10):
        school_gateway.call("GET", URL, {})
    assert not school_gateway.enabled()
    with school_gateway.board_list():
        assert school_gateway.enabled()


def test_gateway_429_and_dead_links_do_not_block_other_hosts(monkeypatch, configured):
    net = Net(monkeypatch)
    monkeypatch.setattr(school_gateway, "_post", lambda *_: httpx.Response(429))
    for i in range(1, 4):
        with pytest.raises(fetch.FetchError):
            fetch.fetch_detail(f"https://nx{i}.skku.edu/a", "agent", 2)

    def send(_, request):
        net.direct.append(str(request.url))
        return httpx.Response(200, content=b"ok")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)
    assert get("https://cse.skku.edu/notice.do")


def test_not_stranded_after_any_direct_success(monkeypatch, configured):
    Net(monkeypatch)
    monkeypatch.setenv("SCHOOL_GATEWAY_DAILY_LIMIT", "0")
    school_gateway.note_direct_success(URL)
    with school_gateway.board_list():
        for url in (URL, OTHER):
            school_gateway.note_direct_failure(url)
    assert not school_gateway.stranded()


@pytest.mark.parametrize("encoding", ["UTF-8", "none", "identity"])
def test_unknown_content_encoding_passes(encoding):
    response = httpx.Response(200, headers={"Content-Encoding": encoding}, stream=httpx.ByteStream(b"x"))
    assert school_gateway.bounded(response).read() == b"x"


@pytest.mark.parametrize("encoding", ["br", "zstd", "compress", "gzip, gzip", "br, UTF-8"])
def test_unbounded_compressions_are_refused(encoding):
    response = httpx.Response(200, headers={"Content-Encoding": encoding}, stream=httpx.ByteStream(b"x"))
    with pytest.raises(school_gateway.TooLarge):
        school_gateway.bounded(response)


@pytest.mark.parametrize("size", [17, 34, 81])
def test_rotation_moves_for_any_board_count(configured, size):
    sources = list(range(size))
    now = datetime(2026, 12, 26, 12, tzinfo=UTC)
    assert job.rotated(sources, now) != job.rotated(sources, now.replace(hour=13))


# --- Lambda 연결 재사용 ---

OK = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"


class School:
    """새 연결마다 소켓 한 쌍을 만들고 준비해 둔 답을 넣는다."""

    def __init__(self, monkeypatch, *first, names=("*.skku.edu", "skku.edu")):
        self.peers, self.replies = [], list(first)
        monkeypatch.setattr(app, "_connect", self.connect)
        monkeypatch.setattr(app, "_names", lambda _: names)

    def connect(self, host, *_):
        ours, theirs = socket.socketpair()
        theirs.sendall(self.replies.pop(0))
        self.peers.append(theirs)
        connection = app.http.client.HTTPConnection(host)
        connection.sock = ours
        return connection

    def sent(self, index):
        return self.peers[index].recv(65536)


def test_reuses_one_connection_across_hosts_without_leaking_headers(public, monkeypatch):
    school = School(monkeypatch, OK)
    assert invoke(URL, headers={"Cookie": "a=secret"})["status"] == 200
    assert b"Cookie: a=secret" in school.sent(0)
    school.peers[0].sendall(b"HTTP/1.1 302 Found\r\nLocation: https://evil.com/\r\nContent-Length: 0\r\n\r\n")
    assert invoke("https://sw.skku.edu/b")["status"] == 302
    sent = school.sent(0)
    assert len(school.peers) == 1 and b"Host: sw.skku.edu\r\n" in sent
    assert b"secret" not in sent and sent.count(b"GET ") == 1


def test_certificate_must_cover_the_host(public, monkeypatch):
    assert app._covers(("*.skku.edu",), "cse.skku.edu")
    assert not app._covers(("*.skku.edu",), "a.cse.skku.edu") and not app._covers(("*.skku.edu",), "skku.edu")
    school = School(monkeypatch, OK, OK, names=("cse.skku.edu",))
    invoke(URL)
    invoke("https://sw.skku.edu/b")
    assert len(school.peers) == 2


def test_address_is_checked_and_matched_on_every_request(public, monkeypatch):
    school = School(monkeypatch, OK, OK)
    invoke(URL)
    monkeypatch.setattr(app.socket, "getaddrinfo", lambda *_, **__: [(2, 1, 6, "", ("10.0.0.1", 443))])
    assert invoke(URL) == {"error": "private"}
    monkeypatch.setattr(app.socket, "getaddrinfo", lambda *_, **__: [(2, 1, 6, "", ("115.145.129.2", 443))])
    assert invoke(URL)["status"] == 200 and len(school.peers) == 2


@pytest.mark.parametrize("first", [
    b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok",
    b"HTTP/1.1 200 OK\r\nContent-Length: 9000000\r\n\r\n",
    b"not http\r\n\r\n",
])
def test_unfinished_or_closing_connections_are_not_kept(public, monkeypatch, first):
    School(monkeypatch, first)
    invoke(URL)
    assert app._pool == {}


@pytest.mark.parametrize("second", [None, b"HTTP/1.1 421 Misdirected\r\nContent-Length: 0\r\n\r\n"])
def test_dead_or_misdirected_reused_connection_retries_once_on_a_new_one(public, monkeypatch, second):
    school = School(monkeypatch, OK, OK)
    invoke(URL)
    if second:
        school.peers[0].sendall(second)
    else:
        school.peers[0].close()
    assert invoke("https://sw.skku.edu/b")["status"] == 200 and len(school.peers) == 2


def test_post_uses_a_new_connection_and_is_never_sent_twice(public, monkeypatch):
    school = School(monkeypatch, OK, b"broken\r\n\r\n")
    invoke(URL)
    result = invoke("https://login.skku.edu/loginAction", "POST", body=b"pw")
    assert result == {"error": "read"} and len(school.peers) == 2
    assert school.sent(1).count(b"POST ") == 1 and b"POST " not in school.sent(0)


def test_no_school_wide_rest_while_gateway_is_usable(monkeypatch, configured):
    with school_gateway.board_list():
        for name in ("a", "b", "c", "d"):
            school_rest.note_connect_timeout(f"https://{name}.skku.edu/")
    assert school_rest.SCHOOL_WIDE not in school_rest.resting_hosts()


def stubborn(monkeypatch, opens_after=None):
    """연결이 시간 초과되는 학교. opens_after초(가짜 시계)부터는 붙는다."""
    clock, attempts = [1000.0], []
    monkeypatch.setattr(app.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(app.time, "sleep", lambda s: clock.__setitem__(0, clock[0] + s))

    def connect(self):
        attempts.append(self.timeout)
        if opens_after is not None and clock[0] >= 1000.0 + opens_after:
            return
        clock[0] += self.timeout
        raise TimeoutError

    monkeypatch.setattr(app._Connection, "connect", connect)
    return clock, attempts


def test_cold_lambda_keeps_connecting_until_the_school_answers(public, monkeypatch):
    clock, attempts = stubborn(monkeypatch, opens_after=56)
    app._connect("cse.skku.edu", "115.145.129.1", clock[0] + app.COLD_TOTAL)
    assert max(attempts) == 3 and len(attempts) > 15 and clock[0] - 1000 < 61
    assert app._reached == {"115.145.129.1"}


def test_cold_budget_is_spent_once_and_warm_keeps_four_times_six(public, monkeypatch):
    clock, attempts = stubborn(monkeypatch)
    with pytest.raises(app.Refused):
        app._connect("cse.skku.edu", "115.145.129.1", clock[0] + app.COLD_TOTAL)
    assert clock[0] - 1000 <= 60.5 and max(attempts) == 3
    attempts.clear()
    with pytest.raises(app.Refused):   # 방금 다 썼다: 짧게
        app._connect("cse.skku.edu", "115.145.129.1", clock[0] + app.TOTAL_DEADLINE)
    assert attempts == [6, 6, 6, 6]
    clock[0] += app.COLD_COOLDOWN
    assert app._cold("115.145.129.1")   # 몇 분 뒤에는 다시 길게
    app._reached.add("115.145.129.1")
    assert not app._cold("115.145.129.1")


def two_boards(monkeypatch, outcomes):
    from datetime import UTC, datetime

    from skku_notice import scheduled_collection as job
    from tests.test_scheduled_collection import MemoryStore

    calls = []

    def listing(url, *_, **__):
        name = url.rsplit("/", 1)[1]
        calls.append(name)
        if outcomes.get(name) and outcomes[name].pop(0):
            raise fetch.FetchError("x") from httpx.ConnectTimeout("blocked")
        return "<html></html>"

    monkeypatch.setattr(job, "fetch_list", listing)
    monkeypatch.setattr(job, "parse_list", lambda *_: [])
    monkeypatch.setattr(job, "rotated", lambda sources, _: sources)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    boards = [{"id": n, "name": n, "kind": "skku-cms", "url": f"https://{n}.skku.edu/{n}"}
              for n in ("one", "two")]
    failures = {}
    result = job.run_collection({"sources": boards, "user_agent": "a", "timeout_seconds": 2}, MemoryStore(),
                                datetime(2026, 11, 7, 12, tzinfo=UTC), failures=failures)
    return calls, result, failures


@pytest.mark.parametrize("fails, failed", [([True], 0), ([True, True], 1)])
def test_unreachable_board_is_tried_once_more_at_the_end(configured, monkeypatch, fails, failed):
    calls, result, failures = two_boards(monkeypatch, {"one": fails})
    assert calls == ["one", "two", "one"] and result == (0, failed) and len(failures) == failed


def test_no_second_try_without_gateway_or_for_a_resting_host(monkeypatch):
    calls, result, failures = two_boards(monkeypatch, {"one": [True]})
    assert calls == ["one", "two"] and result == (0, 1) and failures == {"one": "FetchError"}


def test_no_second_try_for_a_resting_host(configured, monkeypatch):
    monkeypatch.setattr(school_rest, "resting", lambda url: "one" in url and bool(seen.append(1) or seen[1:]))
    seen = []
    calls, result, _ = two_boards(monkeypatch, {"one": [True]})
    assert calls == ["one", "two"] and result == (0, 1)


def test_cold_refused_connection_is_not_hammered(public, monkeypatch):
    clock, attempts = stubborn(monkeypatch)

    def refused(self):
        attempts.append(self.timeout)
        raise ConnectionRefusedError

    monkeypatch.setattr(app._Connection, "connect", refused)
    with pytest.raises(app.Refused):
        app._connect("cse.skku.edu", "115.145.129.1", clock[0] + app.COLD_TOTAL)
    assert len(attempts) <= 21   # 60초에 3초 간격


def test_repeated_503_from_board_lists_rests_the_whole_school():
    school_rest.reset()
    assert not school_rest.note_list_unavailable("https://a.skku.edu/notice.do")
    assert not school_rest.note_list_unavailable("https://a.skku.edu/notice.do")   # 같은 목록은 한 번
    assert not school_rest.note_list_unavailable("https://b.skku.edu/notice.do")
    assert school_rest.note_list_unavailable("https://c.skku.edu/notice.do")
    assert school_rest.SCHOOL_WIDE in school_rest.resting_hosts()


def test_a_successful_answer_resets_the_503_streak():
    school_rest.reset()
    school_rest.note_list_unavailable("https://a.skku.edu/notice.do")
    school_rest.note_list_unavailable("https://b.skku.edu/notice.do")
    school_rest.note_status("https://c.skku.edu/notice.do", 200)
    assert not school_rest.note_list_unavailable("https://d.skku.edu/notice.do")


def test_seoul_only_never_falls_back_to_tokyo(monkeypatch, configured):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    net = Net(monkeypatch, direct="ok")
    assert get() == "<html>ok</html>"
    assert net.direct == [] and len(net.calls) == 1
    monkeypatch.setattr(school_gateway, "TIME_BUDGET", 0)
    with pytest.raises(fetch.RestingError):
        get()
    with httpx.Client(**school_gateway.session_options()) as client:
        with pytest.raises(httpx.ConnectError):
            client.get(URL)
        assert client.get("https://skkustartup.kr/notice_s").text == "direct"
    assert net.direct == ["https://skkustartup.kr/notice_s"] and len(net.calls) == 1


def test_503_retry_after_stops_the_host_immediately(monkeypatch, tmp_path):
    monkeypatch.setattr(school_rest, "STATE_PATH", tmp_path / "rest.json")
    net = Net(monkeypatch, direct="ok")
    def unavailable(_, request):
        net.direct.append(str(request.url))
        return httpx.Response(503, headers={"Retry-After": "600"})
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", unavailable)
    with pytest.raises(fetch.BlockedError):
        get()
    assert net.direct == [URL] and school_rest.resting(URL) and not school_rest.resting(OTHER)


def test_exhausted_gateway_503_is_not_retried_by_list(monkeypatch, configured):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    monkeypatch.setattr(school_gateway, "MAX_EXIT_CHANGES", 0)
    net = Net(monkeypatch, reply={"status": 503, "blocked": 1, "body": b"", "headers": []})
    with pytest.raises(fetch.BlockedError):
        get()
    assert len(net.calls) == 1 and not net.direct


def test_seoul_only_missing_config_and_unapproved_destinations(monkeypatch):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    net = Net(monkeypatch, direct="ok")
    with pytest.raises(fetch.RestingError):
        get()
    with httpx.Client(**school_gateway.session_options()) as client:
        for url in (URL, "https://skku.edu./", "http://cse.skku.edu/", "https://cse.skku.edu:8443/"):
            with pytest.raises(httpx.ConnectError):
                client.get(url)
    assert not net.direct and not net.calls


def test_seoul_only_probe_does_not_open_direct_socket(monkeypatch, configured):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    net = Net(monkeypatch)
    monkeypatch.setattr(board_probe, "_public_addresses", lambda _: ["1.1.1.1"])
    monkeypatch.setattr(board_probe.socket, "create_connection", lambda *_a, **_k: pytest.fail("direct"))
    assert board_probe._get("cse.skku.edu", "/notice.do") == "<html>ok</html>"
    assert len(net.calls) == 1


def test_seoul_only_external_redirect_cannot_bypass_policy(monkeypatch, configured):
    monkeypatch.setenv("SKKU_SCHOOL_GATEWAY_ONLY", "1")
    net = Net(monkeypatch)

    def redirect(_, request):
        assert request.url.host == "outside.example"
        return httpx.Response(302, headers={"Location": URL})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", redirect)
    start = "https://outside.example/"
    with httpx.Client(**school_gateway.client_options(start)) as client:
        assert client.get(start, follow_redirects=True).text == "<html>ok</html>"
    assert len(net.calls) == 1


def test_retry_after_does_not_erase_school_wide_503_streak(monkeypatch, tmp_path):
    monkeypatch.setattr(school_rest, "STATE_PATH", tmp_path / "rest.json")

    def unavailable(_, request):
        return httpx.Response(503, headers={"Retry-After": "600"})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", unavailable)
    for host in ("cse", "sw", "ice"):
        with pytest.raises(fetch.BlockedError):
            get(f"https://{host}.skku.edu/list")
    assert school_rest.SCHOOL_WIDE in school_rest.resting_hosts()


@pytest.mark.parametrize(("host", "target", "reused", "budget", "expected"), [
    ("job.skku.edu", "/Recruit/RecruitView.aspx?rcdx=A1&modalChk=Y", True, 43, 30),
    ("job.skku.edu", "/Recruit/RecruitView.aspx?rcdx=A1&modalChk=Y", False, 43, 30),
    ("job.skku.edu", "/Recruit/RecruitView.aspx?rcdx=A1&modalChk=Y", True, 12, 12),
    ("job.skku.edu", "/Recruit/RecruitInternList.aspx?rp=1", True, 43, 6),
    ("job.skku.edu", "/Recruit/RecruitInternList.aspx?rp=1", False, 43, 18),
    ("other.skku.edu", "/Recruit/RecruitView.aspx?rcdx=A1&modalChk=Y", False, 43, 18),
])
def test_career_detail_first_byte_budget(monkeypatch, host, target, reused, budget, expected):
    from unittest.mock import MagicMock

    monkeypatch.setattr(app.time, "monotonic", lambda: 0)
    connection = MagicMock()
    response = connection.getresponse.return_value
    response.status = 200
    response.getheader.return_value = "2"
    response.read1.side_effect = [b"ok", b""]
    response.will_close = True
    connection.sock.fileno.return_value = 1
    result = app._send(connection, "unused", "GET", target, None, {"Host": host}, budget, reused=reused)
    assert connection.sock.settimeout.call_args_list[0].args == (expected,)
    assert result["status"] == 200


def test_reused_slow_career_detail_does_not_send_again():
    from unittest.mock import MagicMock

    connection = MagicMock()
    connection.getresponse.side_effect = TimeoutError()
    with pytest.raises(app.Refused, match="timeout"):
        app._send(connection, "unused", "GET", "/Recruit/RecruitView.aspx?rcdx=A1&modalChk=Y",
                  None, {"Host": "job.skku.edu"}, app.time.monotonic() + 43, reused=True)
    connection.close.assert_called_once()
