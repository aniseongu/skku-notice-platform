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

    from datetime import UTC, datetime
    now = datetime(2026, 12, 5, tzinfo=UTC)
    server_status.save(Store(), snapshot, now)
    [(method, path, kwargs)] = calls
    assert (method, path, kwargs["params"]) == ("POST", "admin_server_snapshots", {"on_conflict": "id"})
    body = json.loads(kwargs["content"])
    assert body["id"] == 1 and body["collected_at"] == now.isoformat() and body["snapshot"] == snapshot
