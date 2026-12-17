import json

from skku_notice import server_status


def test_meminfo_reads_only_needed_values():
    text = (
        "MemTotal:  974848 kB\nMemFree: 1 kB\nMemAvailable: 705000 kB\n"
        "SwapTotal: 1048572 kB\nSwapFree: 957000 kB\n"
    )
    assert server_status.meminfo(text) == {
        "MemTotal": 974848, "MemAvailable": 705000, "SwapTotal": 1048572, "SwapFree": 957000,
    }


def test_unit_status_reads_systemctl_values():
    service = server_status.parse_show(
        "ActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\n"
        "ExecMainStartTimestamp=@1796475942\nExecMainExitTimestamp=@1796475962\n"
        "MemoryCurrent=[not set]\nMemoryPeak=18446744073709551615\n"
    )
    timer = server_status.parse_show(
        "ActiveState=active\nNextElapseUSecRealtime=Sat 2026-12-05 13:15:11 UTC\n"
    )
    status = server_status.unit_status(service, timer)
    assert status["result"] == "success"
    assert status["exit_status"] == 0
    assert status["started_at"] == "2026-12-05T13:05:42+00:00"
    assert status["finished_at"] == "2026-12-05T13:06:02+00:00"
    assert status["memory_bytes"] is None and status["memory_peak_bytes"] is None
    assert status["next_run_at"] == "2026-12-05T13:15:11+00:00"
    assert server_status.unit_status({}, None)["active"] is None


def test_collect_and_save_use_one_upsert(monkeypatch):
    monkeypatch.setattr(server_status, "systemctl_show", lambda unit, props: {"ActiveState": "active"})
    snapshot = server_status.collect()
    assert set(snapshot["units"]) == {name for name, _, _ in server_status.UNITS}
    assert snapshot["memory_kb"]["total"] and snapshot["disk_bytes"]["total"] > 0
    calls = []

    class Store:
        def _request(self, method, path, **kwargs):
            calls.append((method, path, kwargs))

    server_status.save(Store(), snapshot)
    [(method, path, kwargs)] = calls
    assert (method, path) == ("POST", "rpc/admin_record_server_status")
    assert json.loads(kwargs["content"]) == {"p_snapshot": snapshot}


# --- DB 장애 메일 ---
from datetime import UTC, datetime, timedelta  # noqa: E402


class _Mail:
    def __init__(self, monkeypatch, ok=True):
        self.sent = []
        monkeypatch.setenv("RESEND_API_KEY", "re_test")
        monkeypatch.setenv("FEEDBACK_NOTIFY_EMAIL", "op@example.com")

        def post(url, **kwargs):
            self.sent.append(kwargs["json"])
            return type("R", (), {"status_code": 200 if ok else 500})()

        monkeypatch.setattr(server_status.httpx, "post", post)


def _run(monkeypatch, tmp_path, results, start=None):
    start = start or datetime(2026, 12, 6, 1, 0, tzinfo=UTC)
    it = iter(results)
    monkeypatch.setattr(server_status, "probe_db", lambda store: next(it))
    for i in range(len(results)):
        server_status.watch_db(None, str(tmp_path), start + timedelta(minutes=i))


def test_three_failures_send_one_email_then_no_more(monkeypatch, tmp_path):
    mail = _Mail(monkeypatch)
    _run(monkeypatch, tmp_path, [False, False])
    assert mail.sent == []
    _run(monkeypatch, tmp_path, [False, False, False])
    assert len(mail.sent) == 1
    assert "DB 응답 없음" in mail.sent[0]["subject"]


def test_recovery_sends_one_mail_and_resets(monkeypatch, tmp_path):
    mail = _Mail(monkeypatch)
    _run(monkeypatch, tmp_path, [False, False, False, False, True, True])
    assert [m["subject"] for m in mail.sent] == ["[성공] DB 응답 없음", "[성공] DB 응답 복구"]
    assert server_status.load_state(str(tmp_path)) == {"failures": 0, "emailed": False, "since": None}


def test_success_without_outage_sends_nothing(monkeypatch, tmp_path):
    mail = _Mail(monkeypatch)
    _run(monkeypatch, tmp_path, [True, False, True])
    assert mail.sent == []


def test_missing_resend_env_does_not_crash(monkeypatch, tmp_path):
    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    monkeypatch.delenv("FEEDBACK_NOTIFY_EMAIL", raising=False)
    _run(monkeypatch, tmp_path, [False, False, False, False])


def test_corrupt_state_is_fresh(monkeypatch, tmp_path):
    (tmp_path / server_status.STATE_FILE).write_text("{not json", encoding="utf-8")
    assert server_status.load_state(str(tmp_path))["failures"] == 0
    (tmp_path / server_status.STATE_FILE).write_text('{"failures": "x"}', encoding="utf-8")
    assert server_status.load_state(str(tmp_path))["failures"] == 0
    assert server_status.load_state(None)["failures"] == 0


def test_failed_send_retries_next_probe(monkeypatch, tmp_path):
    mail = _Mail(monkeypatch, ok=False)
    _run(monkeypatch, tmp_path, [False, False, False, False])
    assert len(mail.sent) == 2  # 3번째와 4번째 점검에서 각각 시도


def test_main_probes_even_when_save_fails(monkeypatch, tmp_path):
    monkeypatch.setenv("SUPABASE_URL", "https://abc.supabase.co")
    monkeypatch.setenv("SUPABASE_SECRET_KEY", "sb_secret_x")
    monkeypatch.setenv("STATE_DIRECTORY", str(tmp_path))
    monkeypatch.setattr(server_status, "probe_db", lambda store: False)
    monkeypatch.setattr(server_status, "collect", lambda: {})

    def boom(store, snapshot):
        raise RuntimeError("down")

    monkeypatch.setattr(server_status, "save", boom)
    monkeypatch.setattr(server_status.WorkerRun, "record", lambda self, store: None)
    assert server_status.main() == 1
    assert server_status.load_state(str(tmp_path))["failures"] == 1


def test_402_probe_sends_plan_restriction_mail(monkeypatch, tmp_path):
    mail = _Mail(monkeypatch)
    _run(monkeypatch, tmp_path, ["restricted"] * 3)
    assert [m["subject"] for m in mail.sent] == ["[성공] Supabase 요금제 제한(402)"]
    assert "다음 결제 주기" in mail.sent[0]["text"]


def test_probe_db_classifies_402_separately():
    class C:
        def __init__(self, code): self.code = code
        def get(self, *a, **k):
            return type("R", (), {"status_code": self.code, "is_success": self.code < 300})()

    store = type("S", (), {})()
    store.client = C(402)
    assert server_status.probe_db(store) == "restricted"
    store.client = C(500)
    assert server_status.probe_db(store) is False
    store.client = C(200)
    assert server_status.probe_db(store) is True
