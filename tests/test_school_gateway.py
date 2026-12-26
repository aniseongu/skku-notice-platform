"""학교 창구: 직접 연결이 안 될 때만 쓰는지, Lambda가 거절할 것을 거절하는지. 실제 요청은 없다."""
import base64
import gzip
import importlib.util
import json
import socket
import ssl
import zlib
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest

from skku_notice import board_probe, fetch, school_gateway, school_rest, skku_login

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


def test_lambda_connects_three_times_and_logs_no_query(public, monkeypatch, capsys):
    attempts = []

    def refuse(*_, **kwargs):
        attempts.append(kwargs["timeout"])
        raise TimeoutError

    monkeypatch.setattr(app.socket, "create_connection", refuse)
    assert invoke("https://cse.skku.edu/x?token=abc") == {"error": "connect"}
    assert attempts == [6, 6, 6]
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
    monkeypatch.setattr(app, "_connect", lambda host, address: connection)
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
