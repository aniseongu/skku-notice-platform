"""막힌 출구(서울 Lambda 실행 환경)를 만나면 다른 출구로 다시 보내는지. 실제 요청은 없다."""
import base64
import importlib.util
import json
import logging
import threading
from pathlib import Path

import httpx
import pytest

from skku_notice import school_gateway

URL = "https://cse.skku.edu/notice.do?mode=list"
LOGIN = "https://login.skku.edu/loginAction"
CANVAS = "https://canvas.skku.edu/api/v1/courses"
GATEWAY = "https://abc123.lambda-url.ap-northeast-2.on.aws/"

spec = importlib.util.spec_from_file_location(
    "gateway_app_exit", Path(__file__).parents[1] / "infra/aws/school-gateway/src/app.py")
app = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)


def said(status=200, body=b"", **extra):
    return {"status": status, "headers": [], "body": base64.b64encode(body).decode(), **extra}


BLOCKED = said(503, blocked=1)
UNSENT = said(503, blocked=1, unsent=1)
OK = said(200, b"ok")


class Gate:
    """창구 대신. 학교로 가는 요청은 replies를 차례로, hold는 따로 센다."""

    def __init__(self, monkeypatch, *replies):
        self.replies, self.sent, self.holds, self.order = list(replies), [], 0, []
        self.lock = threading.Lock()

        def post(url, headers, body):
            message = json.loads(body)
            if message.get("hold"):
                with self.lock:
                    self.holds += 1
                return httpx.Response(200, json={"held": 1})
            self.sent.append(message)
            reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
            if isinstance(reply, int):
                return httpx.Response(reply)
            return httpx.Response(200, json=dict(reply))

        monkeypatch.setattr(school_gateway, "_post", post)

    def held(self):
        for thread in school_gateway._holds:
            thread.join(5)
        return self.holds


@pytest.fixture(autouse=True)
def configured(monkeypatch, tmp_path):
    monkeypatch.setattr(school_gateway, "STATE_PATH", tmp_path / "gateway.json")
    monkeypatch.setattr(school_gateway, "_pending", 0)
    monkeypatch.setattr(school_gateway.time, "sleep", lambda _: None)
    monkeypatch.setenv("SCHOOL_GATEWAY_URL", GATEWAY)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "secret")
    monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
    school_gateway.reset()
    yield
    school_gateway.reset()


def call(method="GET", url=URL, content=None):
    with school_gateway.board_list():
        return school_gateway.call(method, url, {"user-agent": "agent"}, content)


def test_blocked_exit_is_held_and_the_same_request_is_sent_again(monkeypatch, caplog):
    gate = Gate(monkeypatch, BLOCKED, OK)
    response = call()
    assert response.status_code == 200 and response.read() == b"ok"
    assert len(gate.sent) == 2 and gate.sent[0] == gate.sent[1] and gate.held() == 1
    assert sum(school_gateway._used(school_gateway.datetime.now(school_gateway.UTC).date().isoformat())
               [:1]) == 3   # 두 번 보낸 것과 hold가 하루 상한에 들어간다
    with caplog.at_level(logging.WARNING):
        school_gateway.reset()
    assert "출구 교체 1회, 막힘 1회" in caplog.text


def test_three_new_exits_per_run_then_503_as_before(monkeypatch, caplog):
    gate = Gate(monkeypatch, BLOCKED)
    with caplog.at_level(logging.WARNING):
        assert call().status_code == 503
        assert len(gate.sent) == 4 and gate.held() == 1 + 2 + 3
        assert call().status_code == 503          # 실행 상한을 다 썼으면 한 번만 보낸다
        assert len(gate.sent) == 5 and gate.held() == 6
        school_gateway.reset()
    assert "출구가 모두 막혔어요" in caplog.text and "출구 교체 3회, 막힘 5회" in caplog.text


@pytest.mark.parametrize("reply", [said(503), said(429), said(403), OK])
def test_only_blocked_replies_are_sent_again(monkeypatch, reply):
    gate = Gate(monkeypatch, reply, OK)
    assert call().status_code == reply["status"]
    assert len(gate.sent) == 1 and gate.held() == 0


def test_post_is_sent_again_only_when_it_never_reached_the_school(monkeypatch):
    gate = Gate(monkeypatch, BLOCKED, OK)
    assert call("POST", LOGIN, b"id=x").status_code == 503
    assert len(gate.sent) == 1 and gate.held() == 0
    gate = Gate(monkeypatch, UNSENT, OK)
    assert call("POST", LOGIN, b"id=x").status_code == 200
    assert len(gate.sent) == 2


@pytest.mark.parametrize("failure", [429, {"error": "connect"}])
def test_failed_retry_keeps_the_school_503(monkeypatch, failure):
    gate = Gate(monkeypatch, BLOCKED, failure)
    assert call().status_code == 503
    assert len(gate.sent) == 2


def test_no_new_exit_after_the_canvas_deadline(monkeypatch):
    gate = Gate(monkeypatch, said(503, blocked=1, canvas=1))
    with school_gateway.own_budget(100, -1):
        assert school_gateway.call("GET", CANVAS, {}).status_code == 503
    assert len(gate.sent) == 1 and gate.held() == 0


def test_daily_limit_also_bounds_retries(monkeypatch):
    monkeypatch.setenv("SCHOOL_GATEWAY_DAILY_LIMIT", "2")
    gate = Gate(monkeypatch, BLOCKED)
    assert call().status_code == 503
    assert len(gate.sent) + gate.held() <= 2


# Lambda


class School:
    def __init__(self, monkeypatch, *replies):
        self.replies, self.requests, self.clock = list(replies), [], [1000.0]
        monkeypatch.setattr(app.socket, "getaddrinfo",
                            lambda *_, **__: [(2, 1, 6, "", ("115.145.129.1", 443))])
        monkeypatch.setattr(app.time, "monotonic", lambda: self.clock[0])
        monkeypatch.setattr(app.time, "sleep", lambda s: self.clock.__setitem__(0, self.clock[0] + s))
        monkeypatch.setattr(app, "_connect", lambda host, *_: host)

        def send(connection, address, method, target, payload, sent, total, *, reused):
            self.requests.append(sent["Host"])
            status, body = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
            canvas = {"canvas": 1} if sent["Host"] == app.CANVAS_HOST else {}
            return {**canvas, "status": status, "headers": [], "body": base64.b64encode(body).decode()}

        monkeypatch.setattr(app, "_send", send)
        monkeypatch.setattr(app, "_pool", {})
        monkeypatch.setattr(app, "_answered", False)
        monkeypatch.setattr(app, "_blocked", {})


def fetch(url=URL, method="GET"):
    return app.fetch(method, url, {}, b"id=x" if method == "POST" else None)


def test_lambda_marks_an_empty_503_and_stops_sending_to_the_school(monkeypatch):
    school = School(monkeypatch, (503, b""))
    first = fetch()
    assert first["blocked"] == 1 and "unsent" not in first
    again = fetch()
    assert again == {"status": 503, "headers": [], "body": "", "blocked": 1, "unsent": 1}
    assert len(school.requests) == 1
    school.clock[0] += app.BLOCK_RECHECK        # 10분 뒤에는 한 번 다시 확인한다
    assert "unsent" not in fetch() and len(school.requests) == 2


def test_lambda_passes_503_from_a_working_exit(monkeypatch):
    school = School(monkeypatch, (200, b"ok"), (503, b""))
    assert "blocked" not in fetch()
    for _ in range(2):
        assert "blocked" not in fetch()
    assert len(school.requests) == 3


@pytest.mark.parametrize("reply", [(503, b"maintenance"), (429, b""), (403, b"")])
def test_lambda_does_not_call_other_answers_blocked(monkeypatch, reply):
    school = School(monkeypatch, reply)
    assert "blocked" not in fetch() and "blocked" not in fetch()
    assert len(school.requests) == 2


def test_lambda_one_host_down_does_not_stop_other_hosts(monkeypatch):
    school = School(monkeypatch, (503, b""), (200, b"ok"))
    assert fetch()["blocked"] == 1
    assert fetch("https://sw.skku.edu/")["status"] == 200
    assert fetch()["status"] == 200 and len(school.requests) == 3


def test_lambda_two_blocked_hosts_block_the_whole_exit(monkeypatch):
    school = School(monkeypatch, (503, b""))
    fetch()
    fetch("https://sw.skku.edu/")
    assert fetch(CANVAS) == {"canvas": 1, "status": 503, "headers": [], "body": "",
                             "blocked": 1, "unsent": 1}
    assert fetch(LOGIN, "POST")["unsent"] == 1 and len(school.requests) == 2


def test_lambda_hold_sends_nothing_and_logs_no_address(monkeypatch, capsys):
    school = School(monkeypatch, (503, b""))
    started = school.clock[0]
    reply = app.handler({"body": json.dumps({"hold": 1, "seconds": 60})}, None)
    assert json.loads(reply["body"]) == {"held": 1}
    assert school.clock[0] - started == app.HOLD_SECONDS == 2 and school.requests == []
    app.handler({"body": json.dumps({"method": "GET", "url": URL})}, None)
    line = capsys.readouterr().out.splitlines()[-1]
    assert f"env={app._ENV}" in line and "blocked=1" in line and "115.145" not in line
    assert "mode=list" not in line
