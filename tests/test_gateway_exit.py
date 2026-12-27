"""막힌 출구(서울 Lambda 실행 환경)를 만나면 다른 출구로 다시 보내는지. 실제 요청은 없다."""
import base64
import importlib.util
import json
import logging
import socket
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
        self.lock, self.release = threading.Lock(), threading.Event()

        def post(url, headers, body):
            message = json.loads(body)
            if message.get("hold"):
                with self.lock:
                    self.holds += 1
                self.release.wait(5)
                return httpx.Response(200, json={"held": 1})
            self.sent.append(message)
            reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
            if isinstance(reply, int):
                return httpx.Response(reply)
            return httpx.Response(200, json=dict(reply))

        monkeypatch.setattr(school_gateway, "_post", post)

    def held(self):
        self.release.set()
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
    assert school_gateway._used(today())["count"] == 3   # 두 번 보낸 것과 hold가 하루 상한에 들어간다
    with caplog.at_level(logging.WARNING):
        school_gateway.reset()
    assert "출구 교체 1회, 막힘 1회" in caplog.text


def test_three_new_exits_per_run_then_503_as_before(monkeypatch, caplog):
    gate = Gate(monkeypatch, BLOCKED)
    with caplog.at_level(logging.WARNING):
        assert call().status_code == 503
        assert len(gate.sent) == 4
        assert call().status_code == 503          # 실행 상한을 다 썼으면 한 번만 보낸다
        assert len(gate.sent) == 5 and gate.held() == 2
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


def today():
    return school_gateway.datetime.now(school_gateway.UTC).date().isoformat()


def saved(**values):
    school_gateway.STATE_PATH.write_text(json.dumps({"day": today(), **values}), encoding="utf-8")


def state():
    school_gateway.flush()
    return json.loads(school_gateway.STATE_PATH.read_text(encoding="utf-8"))


def test_seconds_and_exit_changes_are_saved_per_day(monkeypatch):
    saved(count=5, other=1)                                   # 옛 형식
    gate = Gate(monkeypatch, BLOCKED, OK)
    clock = iter(range(0, 10000, 7))
    monkeypatch.setattr(school_gateway.time, "monotonic", lambda: next(clock))
    assert call().status_code == 200
    gate.held()
    data = state()
    assert data["count"] == 8 and data["other"] == 1 and data["exits"] == 1
    assert data["seconds"] == 2 * 7 + school_gateway.HOLD_CHARGE
    school_gateway.reset()                                    # 다음 실행도 이어 센다
    call()
    assert state()["seconds"] > data["seconds"] and state()["exits"] == 1


@pytest.mark.parametrize("own, limit", [(False, 16000), (True, 4000)])
def test_daily_seconds_stop_the_gateway_with_one_warning(monkeypatch, caplog, own, limit):
    gate = Gate(monkeypatch, OK)
    budget = school_gateway.own_budget(100, 300) if own else school_gateway.board_list()
    saved(count=0, other=0, seconds=limit)
    with caplog.at_level(logging.WARNING), budget:
        assert school_gateway.call("GET", URL, {}) is None
        assert school_gateway.call("GET", URL, {}) is None
    assert gate.sent == [] and caplog.text.count("사용 시간 상한") == 1
    saved(count=0, other=0, seconds=limit - 1)
    with school_gateway.own_budget(100, 300) if own else school_gateway.board_list():
        assert school_gateway.call("GET", URL, {}).status_code == 200


@pytest.mark.parametrize("own, limit", [(False, 30), (True, 10)])
def test_daily_exit_changes_stop_only_the_changing(monkeypatch, caplog, own, limit):
    gate = Gate(monkeypatch, BLOCKED)
    saved(count=0, other=0, exits=limit - 1)
    with caplog.at_level(logging.WARNING), \
            (school_gateway.own_budget(100, 300) if own else school_gateway.board_list()):
        assert school_gateway.call("GET", URL, {}).status_code == 503
        assert school_gateway.call("GET", URL, {}).status_code == 503
    assert len(gate.sent) == 3                                # 1 + 교체 1, 그 뒤는 한 번만
    assert caplog.text.count("출구 교체 하루 상한") == 1 and caplog.text.count("출구가 모두 막혔어요") <= 1


def test_no_more_than_two_holds_at_a_time(monkeypatch):
    gate = Gate(monkeypatch, BLOCKED)
    call()
    assert sum(t.is_alive() for t in school_gateway._holds) == 2
    assert gate.held() == 2


def test_the_all_blocked_warning_is_once_per_run(monkeypatch, caplog):
    Gate(monkeypatch, BLOCKED)
    with caplog.at_level(logging.WARNING):
        for _ in range(3):
            call()
    assert caplog.text.count("출구가 모두 막혔어요") == 1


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
            status, body, *extra = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
            canvas = {"canvas": 1} if sent["Host"] == app.CANVAS_HOST else {}
            return {**canvas, "status": status, "headers": extra[0] if extra else [],
                    "body": base64.b64encode(body).decode()}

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


def test_lambda_503_with_retry_after_is_not_blocked(monkeypatch):
    school = School(monkeypatch, (503, b"", [["Retry-After", "120"]]))
    for _ in range(2):
        reply = fetch()
        assert "blocked" not in reply and reply["headers"] == [["Retry-After", "120"]]
    assert len(school.requests) == 2


def test_retry_after_reaches_the_server(monkeypatch):
    gate = Gate(monkeypatch, {**said(503), "headers": [["Retry-After", "120"]]})
    assert call().headers["retry-after"] == "120" and len(gate.sent) == 1 and gate.held() == 0


def test_lambda_never_shares_a_connection_between_canvas_and_other_hosts(monkeypatch):
    opened = []
    monkeypatch.setattr(app.socket, "getaddrinfo",
                        lambda *_, **__: [(2, 1, 6, "", ("115.145.129.1", 443))])
    monkeypatch.setattr(app, "_names", lambda _: ("*.skku.edu",))
    monkeypatch.setattr(app, "_pool", {})
    monkeypatch.setattr(app, "_answered", False)
    monkeypatch.setattr(app, "_blocked", {})

    def connect(host, *_):
        ours, theirs = socket.socketpair()
        theirs.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
        connection = app.http.client.HTTPConnection(host)
        connection.sock = ours
        opened.append(theirs)
        return connection

    monkeypatch.setattr(app, "_connect", connect)
    assert fetch(CANVAS)["status"] == 200 and app._pool == {}      # 토큰 없이도 남기지 않는다
    assert fetch()["status"] == 200 and len(app._pool) == 1        # 다른 호스트는 전처럼
    assert app.fetch("GET", CANVAS, {"authorization": "Bearer t"})["status"] == 200
    assert len(opened) == 3 and len(app._pool) == 1                # 남은 연결에 토큰을 싣지 않는다
    assert b"Bearer" not in opened[1].recv(65536)


def test_lambda_one_host_down_does_not_stop_other_hosts(monkeypatch):
    school = School(monkeypatch, (503, b""), (200, b"ok"))
    assert fetch()["blocked"] == 1
    assert fetch("https://sw.skku.edu/")["status"] == 200
    assert fetch()["status"] == 200 and len(school.requests) == 3


def test_lambda_three_blocked_hosts_block_the_whole_exit(monkeypatch):
    school = School(monkeypatch, (503, b""))
    fetch()
    assert "unsent" not in fetch("https://sw.skku.edu/")
    assert "unsent" not in fetch("https://math.skku.edu/")   # 두 곳까지는 다른 호스트를 막지 않는다
    assert fetch(CANVAS) == {"canvas": 1, "status": 503, "headers": [], "body": "",
                             "blocked": 1, "unsent": 1}
    assert fetch(LOGIN, "POST")["unsent"] == 1 and len(school.requests) == 3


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


@pytest.mark.parametrize("kind, limit", [("seconds", 16000), ("exits", 30)])
def test_requests_outside_lists_stop_at_half_of_the_daily_time_and_exits(monkeypatch, caplog, kind, limit):
    """그림·본문이 다 써도 게시판 목록은 나머지 절반을 쓴다."""
    other = f"other_{kind}"
    saved(count=0, other=0, **{kind: limit // 2, other: limit // 2})
    gate = Gate(monkeypatch, BLOCKED)
    with caplog.at_level(logging.WARNING):
        for _ in range(2):
            school_gateway.call("GET", URL, {})
    assert len(gate.sent) == (0 if kind == "seconds" else 2)      # 다시 보내지 않는다
    assert caplog.text.count("상한") == 1
    school_gateway.reset()
    gate = Gate(monkeypatch, BLOCKED, OK)
    assert call().status_code == 200 and len(gate.sent) == 2      # 목록은 그대로


def test_time_and_exits_are_counted_by_the_kind_of_request(monkeypatch):
    saved(count=0, other=0, seconds=10, exits=1)                  # 목록 밖 값이 없는 옛 형식
    gate = Gate(monkeypatch, BLOCKED, OK)
    clock = iter(range(0, 10000, 7))
    monkeypatch.setattr(school_gateway.time, "monotonic", lambda: next(clock))
    school_gateway.call("GET", URL, {})
    gate.held()
    data = state()
    assert data["other_seconds"] == data["seconds"] - 10 == 2 * 7 + school_gateway.HOLD_CHARGE
    assert data["other_exits"] == 1 and data["exits"] == 2
    call()
    assert state()["other_seconds"] == data["other_seconds"]      # 목록의 초는 더하지 않는다


def test_canvas_has_its_whole_daily_share(monkeypatch):
    gate = Gate(monkeypatch, OK)
    saved(count=1300, other=0, seconds=2500)                      # 2,400건·4,000초의 절반을 넘겼다
    with school_gateway.own_budget(2400, 300):
        assert school_gateway.call("GET", URL, {}).status_code == 200
    assert len(gate.sent) == 1


def test_a_late_flush_from_yesterday_keeps_todays_file(monkeypatch):
    newer = {"day": "2999-01-01", "count": 7, "other": 1, "seconds": 30.0, "exits": 2}
    school_gateway.STATE_PATH.write_text(json.dumps(newer), encoding="utf-8")
    monkeypatch.setattr(school_gateway, "_pending_day", "2998-12-31")
    monkeypatch.setattr(school_gateway, "_pending", 5)
    monkeypatch.setattr(school_gateway, "_pending_seconds", 100.0)
    school_gateway.flush()
    assert json.loads(school_gateway.STATE_PATH.read_text()) == newer
    assert school_gateway._pending == 0 and school_gateway._pending_seconds == 0
