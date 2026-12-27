"""아이캠퍼스를 서울 창구로 읽는 길: 토큰은 canvas.skku.edu에만 가고 남지 않는다. 실제 요청 없음."""
import base64
import importlib.util
import json
import re
import socket
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest

from skku_notice import canvas, canvas_worker, school_gateway, school_rest
from skku_notice.byok_crypto import b64encode, encrypt_api_key
from skku_notice.learningx import LearningXSession

ROOT = Path(__file__).parents[1]
GATEWAY = "https://abc123.lambda-url.ap-northeast-2.on.aws/"
BASE = "https://canvas.skku.edu"
ME = BASE + "/api/v1/users/self"
TOKEN = "1234~" + "T" * 40
NOW = datetime(2026, 12, 27, 3, 0, tzinfo=UTC)

spec = importlib.util.spec_from_file_location(
    "gateway_app_canvas", ROOT / "infra/aws/school-gateway/src/app.py")
app = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)


@pytest.fixture(autouse=True)
def clean(monkeypatch, tmp_path):
    monkeypatch.setattr(school_gateway, "STATE_PATH", tmp_path / "gateway.json")
    monkeypatch.setattr(school_gateway, "_pending", 0)
    for name in ("SCHOOL_GATEWAY_URL", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
                 "SCHOOL_GATEWAY_DAILY_LIMIT", "SKKU_CANVAS_GATEWAY_LIMIT"):
        monkeypatch.delenv(name, raising=False)
    school_rest.reset()
    monkeypatch.setattr(canvas.time, "sleep", lambda _: None)
    monkeypatch.setattr(app.socket, "getaddrinfo", lambda *_, **__: [(2, 1, 6, "", ("115.145.129.1", 443))])
    monkeypatch.setattr(app.time, "sleep", lambda _: None)
    monkeypatch.setattr(app, "_pool", {})
    monkeypatch.setattr(app, "_reached", set())
    monkeypatch.setattr(app, "_cold_failed", {})
    yield
    school_gateway.reset()


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setenv("SCHOOL_GATEWAY_URL", GATEWAY)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "secret")


def blocked(monkeypatch):
    """서버에서 학교로 직접 연결이 안 된다. 시도한 주소를 돌려준다."""
    tried = []

    def send(_, request):
        tried.append(str(request.url))
        raise httpx.ConnectTimeout("blocked", request=request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)
    return tried


def answers(monkeypatch, make):
    """창구를 흉내 낸다. make(message) → 창구 JSON."""
    calls = []

    def post(url, headers, body):
        message = json.loads(body)
        calls.append(message)
        return httpx.Response(200, json=make(message))

    monkeypatch.setattr(school_gateway, "_post", post)
    return calls


def reply(status=200, headers=(), body=b"[]", canvas_marker=True):
    data = {"status": status, "headers": list(headers), "body": base64.b64encode(body).decode()}
    return {**data, "canvas": 1} if canvas_marker else data


def client(**options):
    return httpx.Client(transport=school_gateway.Transport(), **options)


def http(status, body=b"", *headers):
    head = [f"HTTP/1.1 {status}", f"Content-Length: {len(body)}", "Connection: close", *headers]
    return ("\r\n".join(head) + "\r\n\r\n").encode() + body


def school(monkeypatch, route):
    """진짜 Lambda 코드 뒤의 학교. route(host, method, target) → HTTP 응답 바이트. 받은 요청을 돌려준다."""
    seen = []

    def connect(host, *_):
        ours, theirs = socket.socketpair()

        class Connection(app.http.client.HTTPConnection):
            def request(self, method, target, body=None, headers=None):
                seen.append({"host": headers["Host"], "method": method, "target": target,
                             "headers": {k.lower(): v for k, v in headers.items()}, "body": body})
                theirs.sendall(route(headers["Host"], method, target))
                theirs.shutdown(socket.SHUT_WR)
                super().request(method, target, body=body, headers=headers)

        connection = Connection(host)
        connection.sock = ours
        connection.peer = theirs
        return connection

    monkeypatch.setattr(app, "_connect", connect)

    def post(url, headers, body):
        result = app.handler({"body": body.decode()}, None)
        return httpx.Response(200, json=json.loads(result["body"]))

    monkeypatch.setattr(school_gateway, "_post", post)
    return seen


def icampus(host, method, target):
    assert host == "canvas.skku.edu"
    path = target.partition("?")[0]
    if path == "/api/v1/users/self/favorites/courses":
        if "page=2" in target:
            return http("200 OK", json.dumps([{"id": 102, "name": "운영체제"}]).encode())
        return http("200 OK", json.dumps([{"id": 101, "name": "자료구조"}]).encode(),
                    f'Link: <{BASE}{path}?page=2>; rel="next"')
    if path == "/api/v1/courses/101/tabs":
        tool = {"id": "context_external_tool_9", "label": "강의콘텐츠"}
        return http("200 OK", json.dumps([tool]).encode())
    if path == "/api/v1/courses/101/external_tools/sessionless_launch":
        url = f"{BASE}/courses/101/external_tools/9?verifier=secret-verifier"
        return http("200 OK", json.dumps({"url": url}).encode())
    if path == "/courses/101/external_tools/9":
        return http("200 OK", f'<form method="POST" action="{BASE}/learningx/lti">'
                    '<input type="hidden" name="oauth_signature" value="secret-signature"></form>'.encode(),
                    "Set-Cookie: canvas_session=secret-cookie; Path=/; Secure")
    if path == "/learningx/lti" and method == "POST":
        return http("302 Found", b"", f"Location: {BASE}/learningx/lti",
                    "Set-Cookie: xn_api_token=secret-temporary; Path=/; Secure")
    if path.endswith("/assignments"):
        course = path.split("/")[4]
        return http("200 OK", json.dumps([{"id": int(course) + 1, "name": f"과제 {course}",
                                           "due_at": "2027-01-10T00:00:00Z"}]).encode())
    if path.startswith("/learningx/api/v1/courses/"):
        return http("200 OK", b"[]")
    raise AssertionError(path)


def test_canvas_reads_everything_through_the_gateway(monkeypatch, configured, capsys, caplog):
    tried = blocked(monkeypatch)
    seen = school(monkeypatch, icampus)
    incomplete = []
    with school_gateway.own_budget(100, 300):
        items = canvas.read_canvas(TOKEN, NOW, gap=0, reserve_learningx=lambda: True,
                                   on_incomplete=lambda: incomplete.append(1))
    assert [item.title for item in items] == ["과제 101", "과제 102"] and incomplete == []   # link를 따라갔다
    assert len(tried) == 1   # 직접 연결은 한 번만 두드린다
    auth = {s["target"].partition("?")[0]: s["headers"].get("authorization") for s in seen}
    assert auth["/api/v1/courses/102/assignments"] == f"Bearer {TOKEN}"
    assert auth["/learningx/api/v1/courses/101/modules"] == "Bearer secret-temporary"
    assert auth["/courses/101/external_tools/9"] is None and auth["/learningx/lti"] is None  # LTI엔 토큰 없음
    posted = next(s for s in seen if s["method"] == "POST")
    assert b"oauth_signature=secret-signature" in posted["body"]
    assert "canvas_session=secret-cookie" in posted["headers"]["cookie"]
    out = capsys.readouterr()
    for text in (out.out, out.err, caplog.text):
        assert TOKEN not in text and "secret" not in text and "verifier" not in text


@pytest.mark.parametrize("url", [
    "https://cse.skku.edu/x", "https://skku.edu/x", "https://a.canvas.skku.edu/x",
    "https://canvas.skku.edu./x", "https://canvas-skku.skku.edu/x",
])
def test_the_server_drops_authorization_for_every_other_host(monkeypatch, configured, url):
    blocked(monkeypatch)
    calls = answers(monkeypatch, lambda _: reply())
    with client(headers={"Authorization": f"Bearer {TOKEN}"}) as session:
        try:
            session.get(url)
        except httpx.ConnectTimeout:
            pass
    school_gateway.call("GET", url, {"authorization": f"Bearer {TOKEN}"})
    assert TOKEN not in json.dumps(calls)


def test_a_redirect_to_another_host_does_not_take_the_token(monkeypatch, configured):
    blocked(monkeypatch)
    calls = answers(monkeypatch, lambda m: reply(302, [["Location", "https://cse.skku.edu/next"]])
                    if m["url"] == ME else reply())
    with client(headers={"Authorization": f"Bearer {TOKEN}"}, follow_redirects=True) as session:
        assert session.get(ME).status_code == 200
    assert [m["headers"].get("authorization") for m in calls] == [f"Bearer {TOKEN}", None]


@pytest.mark.parametrize("status", [200, 401])
def test_an_old_gateway_is_never_read_as_a_rejected_token_or_a_short_list(monkeypatch, configured, status):
    """옛 Lambda는 authorization과 link를 버린다. 그 401·첫 쪽만 있는 목록을 믿으면 안 된다."""
    blocked(monkeypatch)
    answers(monkeypatch, lambda _: reply(status, canvas_marker=False))
    with school_gateway.own_budget(100, 300), pytest.raises(canvas.CanvasError, match="Canvas 연결 실패"):
        canvas.read_canvas(TOKEN, NOW, gap=0)


def test_the_lambda_passes_authorization_and_link_only_for_canvas(monkeypatch, capsys):
    seen = school(monkeypatch, lambda *_: http("200 OK", b"[]", 'Link: <https://x.skku.edu/>; rel="next"'))
    headers = {"Authorization": f"Bearer {TOKEN}"}

    def invoke(url):
        message = {"method": "GET", "url": url, "headers": headers}
        return json.loads(app.handler({"body": json.dumps(message)}, None)["body"])

    ours = invoke(ME + "?access=secret-query")
    other = invoke("https://cse.skku.edu/x")
    assert seen[0]["headers"]["authorization"] == f"Bearer {TOKEN}"
    assert "authorization" not in seen[1]["headers"]
    assert ours["canvas"] == 1 and "Link" in dict(ours["headers"])
    assert "canvas" not in other and "Link" not in dict(other["headers"])
    out = capsys.readouterr().out
    assert TOKEN not in out and "secret" not in out


@pytest.mark.parametrize("path, allowed", [
    ("/learningx/lti", True), ("/learningx/lti/a/b-c_1", True), ("/learningx/launch/", True),
    ("/learningx/sso?x=1", True), ("/learningx/api/v1/courses/1/modules", False), ("/learningx/ltix", False),
    ("/learningx/lti/../../api/v1/x", False), ("/api/v1/courses", False), ("/login/oauth2/token", False),
    ("/x/learningx/lti", False),
])
def test_only_the_lti_form_posts_are_allowed_on_canvas(monkeypatch, path, allowed):
    school(monkeypatch, lambda *_: http("200 OK"))
    message = {"method": "POST", "url": BASE + path, "headers": {},
               "body": base64.b64encode(b"a=1").decode()}
    result = json.loads(app.handler({"body": json.dumps(message)}, None)["body"])
    assert ("status" in result) is allowed
    assert school_gateway.post_allowed(BASE + path) is allowed


def test_the_lti_form_has_its_own_size_limit(monkeypatch):
    school(monkeypatch, lambda *_: http("200 OK"))

    def post(url, size):
        body = base64.b64encode(b"a" * size).decode()
        message = {"method": "POST", "url": url, "headers": {}, "body": body}
        return json.loads(app.handler({"body": json.dumps(message)}, None)["body"])

    assert post(BASE + "/learningx/lti", 32 * 1024)["status"] == 200
    assert post(BASE + "/learningx/lti", 32 * 1024 + 1) == {"error": "post-body"}
    assert post("https://login.skku.edu/loginAction", 8 * 1024 + 1) == {"error": "post-body"}


def test_without_gateway_settings_canvas_connects_directly_as_before(monkeypatch):
    tried = blocked(monkeypatch)
    calls = answers(monkeypatch, lambda _: reply())
    session = LearningXSession()
    assert not isinstance(session.client._transport, school_gateway.Transport)
    session.close()
    with school_gateway.own_budget(100, 0), pytest.raises(canvas.CanvasError, match="Canvas 연결 실패"):
        canvas.read_canvas(TOKEN, NOW, gap=0)
    assert len(tried) == 3 and calls == []


def test_the_worker_has_its_own_daily_limit_and_deadline(monkeypatch, configured):
    blocked(monkeypatch)
    calls = answers(monkeypatch, lambda _: reply())
    with school_gateway.own_budget(3, 300), client() as session:
        for _ in range(3):
            assert session.get(ME).status_code == 200   # 목록이 아닌 요청의 절반 제한이 없다
        with pytest.raises(httpx.ConnectTimeout):
            session.get(ME)
    assert len(calls) == 3
    assert school_gateway.daily_limit() == school_gateway.DAILY_LIMIT   # 밖에서는 전과 같다
    with school_gateway.own_budget(100, 0), client() as session, pytest.raises(httpx.ConnectTimeout):
        session.get(ME)
    assert len(calls) == 3   # 시간이 다 되면 창구로는 보내지 않는다


def test_a_broken_gateway_is_turned_off_after_three_tries(monkeypatch, configured):
    blocked(monkeypatch)
    calls = answers(monkeypatch, lambda _: {"error": "internal"})
    with school_gateway.own_budget(100, 300), client() as session:
        for _ in range(5):
            with pytest.raises(httpx.ConnectTimeout):
                session.get(ME)
    assert len(calls) == school_gateway.MAX_FAILURES


class Store:
    def __init__(self):
        self.done = []

    def tokens(self):
        return [{"user_id": f"user-{i}"} for i in range(3)]


@pytest.mark.parametrize("gateway, expected", [(True, 2), (False, 3)])
def test_no_user_is_started_near_the_unit_timeout(monkeypatch, request, gateway, expected):
    if gateway:
        request.getfixturevalue("configured")
    clock = [1000.0]
    monkeypatch.setattr(canvas_worker.time, "monotonic", lambda: clock[0])

    def process(store, key, row, now, read):
        clock[0] += canvas_worker.START_SECONDS / 2
        return "error"

    monkeypatch.setattr(canvas_worker, "process_user", process)
    counts = canvas_worker.run(Store(), "key", NOW)
    assert counts["error"] == expected and counts["skipped"] == 0


@pytest.mark.parametrize("env, limit", [(None, canvas_worker.CANVAS_DAILY_LIMIT), ("0", 0)])
def test_the_worker_runs_inside_its_own_budget(monkeypatch, env, limit):
    seen = []

    class FakeStore:
        def __init__(self, *args):
            self.client = httpx.Client()

    if env is not None:
        monkeypatch.setenv("SKKU_CANVAS_GATEWAY_LIMIT", env)
    monkeypatch.setattr(canvas_worker, "CanvasStore", FakeStore)
    monkeypatch.setattr(canvas_worker, "run", lambda *_: seen.append(school_gateway.daily_limit()) or {
        "ok": 1, "partial": 0, "rejected": 0, "error": 0, "skipped": 0, "skipped_ok": 0})
    assert canvas_worker.main() == 0 and seen == [limit]


def test_limits_and_unit_settings_fit_together():
    template = (ROOT / "infra/aws/school-gateway/template.yaml").read_text(encoding="utf-8")
    alarm = int(re.search(r"DailyCallAlarm:\s+Type: Number\s+Default: (\d+)", template)[1])
    assert school_gateway.DAILY_LIMIT + canvas_worker.CANVAS_DAILY_LIMIT <= alarm
    unit = (ROOT / "infra/oracle/skku-notice-canvas.service").read_text(encoding="utf-8")
    assert "EnvironmentFile=-/etc/skku-notice/school-gateway.env" in unit
    assert "StateDirectory=skku-notice-canvas\n" in unit
    assert "Environment=SKKU_GATEWAY_STATE=/var/lib/skku-notice-canvas/school-gateway-usage.json" in unit
    timeout = int(re.search(r"TimeoutStartSec=(\d+)", unit)[1])
    assert canvas_worker.GATEWAY_SECONDS + school_gateway.CALL_TIMEOUT.read < timeout
    assert canvas_worker.START_SECONDS < canvas_worker.GATEWAY_SECONDS


def test_the_deadline_never_blocks_a_working_direct_connection(monkeypatch, configured):
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", lambda *_: httpx.Response(200, content=b"[]"))
    calls = answers(monkeypatch, lambda _: reply())
    with school_gateway.own_budget(100, 0), client() as session:
        assert session.get(ME).status_code == 200
    assert calls == []


@pytest.mark.parametrize("answer", [{"error": "connect"}, {"error": "too-large"}])
def test_a_failure_through_the_gateway_is_not_retried(monkeypatch, configured, answer):
    tried = blocked(monkeypatch)
    calls = answers(monkeypatch, lambda _: answer)
    with school_gateway.own_budget(100, 300), pytest.raises(canvas.CanvasError, match="Canvas 연결 실패"):
        canvas.read_canvas(TOKEN, NOW, gap=0)
    assert len(calls) == 1 and len(tried) == 1


@pytest.mark.parametrize("daily", [100, 0])
def test_after_the_deadline_a_direct_failure_is_not_retried(monkeypatch, configured, daily):
    tried = blocked(monkeypatch)
    calls = answers(monkeypatch, lambda _: reply())
    with school_gateway.own_budget(daily, -1), pytest.raises(canvas.CanvasError, match="Canvas 연결 실패"):
        canvas.read_canvas(TOKEN, NOW, gap=0)
    assert len(tried) == 1 and calls == []


def test_direct_failures_without_the_gateway_are_retried_as_before(monkeypatch, configured):
    tried = blocked(monkeypatch)
    calls = answers(monkeypatch, lambda _: reply())
    with school_gateway.own_budget(0, 300), pytest.raises(canvas.CanvasError, match="Canvas 연결 실패"):
        canvas.read_canvas(TOKEN, NOW, gap=0)
    assert len(tried) == 3 and calls == []


@pytest.mark.parametrize("headers, kept", [
    ({"Authorization": f"Bearer {TOKEN}"}, False), ({"cookie": "a=b"}, False), ({}, False),
])
def test_the_lambda_does_not_reuse_a_connection_that_carried_a_secret(monkeypatch, headers, kept):
    school(monkeypatch, lambda *_: b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]")
    message = {"method": "GET", "url": ME, "headers": headers}
    assert json.loads(app.handler({"body": json.dumps(message)}, None)["body"])["status"] == 200
    assert bool(app._pool) is kept


@pytest.mark.parametrize("fails", [False, True])
def test_gateway_warnings_go_to_the_journal_not_to_the_users_reason(monkeypatch, configured, capsys, fails):
    blocked(monkeypatch)
    answers(monkeypatch, lambda _: {"error": "internal"})
    master = b64encode(b"k" * 32)
    updates = []

    class Users:
        def tokens(self):
            return [{"user_id": "user-secret-id", "state": {},
                     "ciphertext": encrypt_api_key(master, "user-secret-id:canvas", TOKEN, b"i" * 12)}]

        def update(self, user_id, fields):
            updates.append(fields)

        def add_alerts(self, *_):
            pass

    def read(token, now, **_):
        with client() as session:
            try:
                session.get(ME)
            except httpx.ConnectTimeout:
                if fails:
                    raise canvas.CanvasError("Canvas 연결 실패") from None
        return []

    with school_gateway.own_budget(100, 300):
        canvas_worker.run(Users(), master, NOW, read)
    err = capsys.readouterr().err
    assert "학교 창구 실패: canvas.skku.edu" in err
    assert TOKEN not in err and "user-secret-id" not in err
    assert "학교 창구" not in (updates[-1]["last_reason"] or "")
