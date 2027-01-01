# ruff: noqa: E501  (한국어 문구와 상태 열 이름이 한 줄에 있다)
import sys
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from skku_notice import canvas_worker as worker
from skku_notice.byok_crypto import b64encode, encrypt_api_key
from skku_notice.canvas import CanvasError
from skku_notice.canvas_alerts import CanvasItem

MASTER = b64encode(b"k" * 32)
NOW = datetime(2026, 11, 7, 12, 0, tzinfo=UTC)
TOKEN = "1234~" + "T" * 40


def row(user="user-a", state=None, last_run_at=None, secret=TOKEN):
    return {
        "user_id": user,
        "ciphertext": encrypt_api_key(MASTER, f"{user}:canvas", secret, b"i" * 12),
        "state": state or {},
        "last_run_at": last_run_at,
    }


class Store:
    def __init__(self, rows):
        self.rows, self.updates, self.alerts = rows, [], []

    def tokens(self):
        return self.rows

    def update(self, user_id, fields):
        self.updates.append((user_id, fields))

    def add_alerts(self, user_id, alerts):
        self.alerts.extend((user_id, a) for a in alerts)

    def disable(self, user_id, updated_at, fields):
        self.updates.append((user_id, fields))
        return True

    def has_problem_alert(self, user_id, updated_at):
        return any(owner == user_id for owner, _ in self.alerts)


def item(hours=2.0):
    return CanvasItem("k1", "과제 1", "소프트웨어공학", "과제", NOW + timedelta(hours=hours), "https://canvas.skku.edu/x")


def reader(items=(), incomplete=False, error=None, noise=""):
    def read(token, now, reserve_learningx=None, on_incomplete=None):
        assert token == TOKEN
        if reserve_learningx:
            reserve_learningx()
        if noise:
            print(noise, file=sys.stderr)
        if error:
            raise error
        if incomplete and on_incomplete:
            on_incomplete()
        return list(items)
    return read


def test_first_read_only_records_existing_items_without_alerting():
    store = Store([row()])
    assert worker.process_user(store, MASTER, store.rows[0], NOW, reader([item()])) == "ok"
    assert store.alerts == []
    fields = store.updates[-1][1]
    assert fields["state"]["initialized"] is True and fields["last_reason"] is None
    assert any("k1|m180" in key for key in fields["state"]["notified"])


def test_later_reads_queue_deadline_alerts_once():
    first = Store([row()])
    worker.process_user(first, MASTER, first.rows[0], NOW, reader([]))
    state = first.updates[-1][1]["state"]
    second = Store([row(state=state)])
    worker.process_user(second, MASTER, second.rows[0], NOW + timedelta(hours=2), reader([item(3.0)]))
    titles = [a.title for _, a in second.alerts]
    assert any("마감까지" in title for title in titles)
    third = Store([row(state=second.updates[-1][1]["state"])])
    worker.process_user(third, MASTER, third.rows[0], NOW + timedelta(hours=2, minutes=30), reader([item(3.0)]))
    assert [a for _, a in third.alerts if "마감까지" in a.title] == []


def test_incomplete_reads_record_the_reason_and_use_the_partial_summary_wording():
    state = {"initialized": True, "notified": {}}
    store = Store([row(state=state)])
    late = datetime(2026, 11, 7, 13, 0, tzinfo=UTC)  # 22:00 KST, after the summary time
    noise = "강의 조회 대기: 강의 API HTTP 403"
    assert worker.process_user(store, MASTER, store.rows[0], late, reader([item()], incomplete=True, noise=noise)) == "partial"
    fields = store.updates[-1][1]
    assert "강의 API HTTP 403" in fields["last_reason"] and TOKEN not in fields["last_reason"]
    summary = [a for _, a in store.alerts if "마감" in a.title or "확인하지 못했습니다" in a.title]
    assert any(a.title == worker.INCOMPLETE_TITLE for a in summary)
    assert fields["state"]["partial_summary_sent_on"] == "2026-11-07"
    assert fields["state"]["summary_sent_on"] is None


def test_rejected_token_disables_the_row_and_queues_one_notice():
    store = Store([row()])
    assert worker.process_user(store, MASTER, store.rows[0], NOW, reader(error=CanvasError("토큰 거절"))) == "rejected"
    fields = store.updates[-1][1]
    assert fields["disabled_at"] and "다시 등록" in fields["last_error"]
    assert [a.title for _, a in store.alerts] == ["아이캠퍼스 연결이 끊겼습니다"]
    assert TOKEN not in str(store.updates) + str(store.alerts)


def test_other_failures_keep_the_token_and_never_leak_it():
    store = Store([row()])
    error = CanvasError(f"Canvas 응답 오류 {TOKEN}")
    assert worker.process_user(store, MASTER, store.rows[0], NOW, reader(error=error)) == "error"
    fields = store.updates[-1][1]
    assert "disabled_at" not in fields and TOKEN not in str(fields)


def test_a_token_moved_to_another_user_is_disabled_and_never_sent():
    moved = row("user-b")
    moved["ciphertext"] = row("user-a")["ciphertext"]
    store = Store([moved])
    assert worker.process_user(store, MASTER, moved, NOW, reader()) == "error"
    assert store.updates[0][1]["disabled_at"] and store.alerts == []


def test_each_user_runs_at_most_once_per_hour():
    recent = (NOW - timedelta(minutes=30)).isoformat()
    store = Store([row(last_run_at=recent), row("user-c", last_run_at=(NOW - timedelta(hours=2)).isoformat())])
    # user-c's ciphertext is bound to its own id, so the same fake token works for it
    counts = worker.run(store, MASTER, NOW, reader())
    assert counts["skipped"] == 1 and counts["ok"] == 1


def test_alert_kind_and_summary_time_follow_the_users_settings():
    from datetime import time

    from skku_notice.canvas_alerts import CanvasAlert

    assert worker.alert_kind(CanvasAlert("t", "b", "u", summary_day="2026-11-08")) == "summary"
    assert worker.alert_kind(CanvasAlert("아이캠퍼스 연결이 끊겼습니다", "b", "u")) == "problem"
    assert worker.alert_kind(CanvasAlert("과제 마감까지 3시간 남았습니다", "b", "u")) == "deadline"
    assert worker.summary_time_of("07:30:00") == time(7, 30)
    assert worker.summary_time_of("21:00") == time(21, 0)
    for bad in (None, "", "아침", "25:99", 7):
        assert worker.summary_time_of(bad) == time(21, 0), bad


def test_the_summary_waits_for_the_users_own_summary_time():
    state = {"initialized": True, "notified": {}}
    morning = datetime(2026, 11, 7, 0, 0, tzinfo=UTC)   # 09:00 KST
    early = Store([{**row(state=state), "summary_time": "08:00:00"}])
    worker.process_user(early, MASTER, early.rows[0], morning, reader([item(30.0)]))
    assert any(a.summary_day for _, a in early.alerts), "08:00 summary is due at 09:00"
    late = Store([{**row(state=state), "summary_time": "21:00:00"}])
    worker.process_user(late, MASTER, late.rows[0], morning, reader([item(30.0)]))
    assert not any(a.summary_day for _, a in late.alerts), "21:00 summary is not due yet at 09:00"


@pytest.mark.parametrize(
    ("counts", "expected"),
    [
        ({"error": 3}, 1),                              # 전원 실패는 실패로 끝낸다
        ({"error": 1, "skipped": 2}, 1),
        ({"skipped": 2}, 1),                            # 기다리는 사용자도 마지막 시도가 실패
        ({"error": 1, "skipped": 2, "skipped_ok": 1}, 0),
        ({"error": 2, "ok": 1}, 0),                     # 일부만 실패
        ({"error": 2, "partial": 1}, 0),
        ({"error": 2, "rejected": 1}, 0),               # 토큰 거절은 아이캠퍼스까지 닿은 것
        ({"rejected": 2}, 0),
        ({"skipped": 3, "skipped_ok": 3}, 0),
        ({}, 0),                                        # 연결한 사용자가 없음
    ],
)
def test_main_fails_only_when_every_processed_user_errored(monkeypatch, capsys, counts, expected):
    full = {"ok": 0, "partial": 0, "rejected": 0, "error": 0, "skipped": 0, "skipped_ok": 0, **counts}

    class Client:
        def close(self):
            pass

    class FakeStore:
        def __init__(self, *args):
            self.client = Client()

    monkeypatch.setattr(worker, "CanvasStore", FakeStore)
    monkeypatch.setattr(worker, "run", lambda *args: full)
    assert worker.main() == expected
    assert f"error={full['error']}" in capsys.readouterr().out   # 요약 줄은 늘 남긴다


def ran(user, minutes_ago, ok_minutes_ago=None, reason="아이캠퍼스 조회 실패: Canvas 연결 실패"):
    """마지막 시도(와 마지막 성공)가 있는 행. 성공하면 두 시각이 같다."""

    def at(minutes):
        return (NOW - timedelta(minutes=minutes)).isoformat()

    return {**row(user, last_run_at=at(minutes_ago)),
            "last_ok_at": None if ok_minutes_ago is None else at(ok_minutes_ago), "last_reason": reason}


@pytest.mark.parametrize(
    ("rows", "expected"),
    [
        ([ran("a", 30), ran("b", 30, ok_minutes_ago=200)], 1),     # 모두 기다리는 중, 마지막 시도는 실패
        ([ran("a", 30), ran("b", 30, ok_minutes_ago=30)], 0),      # 한 명은 마지막 시도가 성공(partial 포함)
        ([ran("a", 30), ran("b", 30, reason="토큰 거절")], 0),       # 토큰을 다시 등록한 직후
        ([], 0),
    ],
)
def test_a_run_that_only_waits_keeps_reporting_the_last_failure(rows, expected):
    store = Store(rows)
    counts = worker.run(store, MASTER, NOW, reader(error=AssertionError("요청하면 안 된다")))
    assert store.updates == [] and worker.exit_code(counts) == expected


@pytest.mark.parametrize(
    ("others", "expected"),
    [
        ([ran("b", 30)], 1),                        # 전원 장애
        ([ran("b", 30, ok_minutes_ago=30)], 0),     # 한 사용자만 실패
        ([], 1),                                    # 새 사용자 한 명의 첫 시도가 실패(구별 불가)
    ],
)
def test_one_failing_user_is_told_apart_from_an_outage(others, expected):
    store = Store([ran("a", 90), *others])
    counts = worker.run(store, MASTER, NOW, reader(error=CanvasError("Canvas 연결 실패")))
    assert counts["error"] == 1 and worker.exit_code(counts) == expected


def test_the_token_query_reads_what_the_exit_code_needs():
    seen = {}

    class Fake:
        def _request(self, method, table, params):
            seen.update(params)
            return type("R", (), {"json": lambda self: []})()

    worker.CanvasStore.tokens(Fake())
    assert {"last_run_at", "last_ok_at", "last_reason"} <= set(seen["select"].split(","))


class Reregistered(Store):
    """조회하는 사이 사용자가 토큰을 다시 등록했다."""

    def disable(self, user_id, updated_at, fields):
        self.seen = updated_at
        return False


@pytest.mark.parametrize("broken", ["rejected", "decrypt"])
def test_an_old_result_does_not_disable_a_new_token(broken):
    data = {**row(), "updated_at": "2026-12-27T01:00:00.123456+00:00"}
    if broken == "decrypt":
        data["ciphertext"] = "x" * 60
    store = Reregistered([data])
    worker.process_user(store, MASTER, data, NOW, reader(error=CanvasError("토큰 거절")))
    assert store.seen == data["updated_at"] and store.updates == [] and store.alerts == []


def test_disabling_is_conditional_on_the_token_that_was_read(monkeypatch):
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(200, json=[] if request.method == "PATCH" else [])

    store = worker.CanvasStore("https://example.supabase.co", "sb_secret_test")
    store.client = httpx.Client(transport=httpx.MockTransport(handle), base_url=store.client.base_url)
    store.tokens()
    assert "updated_at" in requests[0].url.params["select"]
    stamp = "2026-12-27T01:00:00.123456+00:00"
    assert store.disable("u1", stamp, {"disabled_at": "now"}) is False
    patch = requests[1]
    assert patch.url.params["updated_at"] == f"eq.{stamp}" and patch.url.params["user_id"] == "eq.u1"
    assert patch.url.params["select"] == "user_id" and "ciphertext" not in str(patch.url)


class Flaky(Store):
    """알림 저장이나 끄기가 한 번 실패하는 저장소. 끄면 다음 조회에서 빠진다."""

    def __init__(self, rows, fail):
        super().__init__(rows)
        self.fail, self.disabled = fail, False

    def _once(self, step):
        if self.fail == step:
            self.fail = None
            raise worker.StoreError(step)

    def disable(self, user_id, updated_at, fields):
        if "disabled_at" in fields:
            self._once("disable")
            self.disabled = True
        return super().disable(user_id, updated_at, fields)

    def add_alerts(self, user_id, alerts):
        self._once("insert")
        super().add_alerts(user_id, alerts)
        self._once("insert-answer-lost")


@pytest.mark.parametrize("fail", ["insert", "insert-answer-lost", "disable"])
def test_a_rejected_token_is_announced_exactly_once_despite_a_store_failure(fail):
    data = {**row(), "updated_at": "2026-12-27T01:00:00+00:00"}
    store = Flaky([data], fail)
    rejected = reader(error=CanvasError("토큰 거절"))
    with pytest.raises(worker.StoreError):
        worker.process_user(store, MASTER, data, NOW, rejected)
    assert not store.disabled                      # 다음 실행이 다시 본다
    assert worker.process_user(store, MASTER, data, NOW + timedelta(hours=2), rejected) == "rejected"
    assert store.disabled and len(store.alerts) == 1


def test_an_earlier_problem_alert_is_searched_since_the_token_was_registered():
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(200, json=[{"id": 1}])

    store = worker.CanvasStore("https://example.supabase.co", "sb_secret_test")
    store.client = httpx.Client(transport=httpx.MockTransport(handle), base_url=store.client.base_url)
    stamp = "2026-12-27T01:00:00+00:00"
    assert store.has_problem_alert("u1", stamp) is True
    params = requests[0].url.params
    assert requests[0].url.path.endswith("/user_canvas_alerts") and params["user_id"] == "eq.u1"
    assert params["kind"] == "eq.problem" and params["created_at"] == f"gte.{stamp}"
