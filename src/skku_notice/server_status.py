"""서버 메모리·디스크·워커 상태를 모아 관리자 화면용 표(최신 한 줄 + 그래프 이력)에 남긴다.

/proc과 `systemctl show`만 읽는다. 다른 워커를 건드리거나 기다리지 않고, 실패해도 다음 실행에서 다시 쓴다.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from datetime import UTC, datetime
from typing import Any

from skku_notice.scheduled_collection import NoticeStore, WorkerRun, error_kind

# 관리자 화면에 보일 워커. 타이머가 있는 것은 다음 실행 시각도 읽는다.
UNITS: tuple[tuple[str, str, bool], ...] = (
    ("crawl", "skku-notice-crawl", True),
    ("jasoseol", "skku-notice-jasoseol", True),
    ("ocr", "skku-notice-ocr", True),
    ("judge", "skku-notice-judge", True),
    ("push", "skku-notice-push", True),
    ("canvas", "skku-notice-canvas", True),
    ("gcal", "skku-notice-gcal", True),
    ("indexnow", "skku-notice-indexnow", True),
    ("api", "skku-notice-api", False),
    ("status", "skku-notice-status", True),
    ("sampler", "skku-notice-sampler", False),
)
SERVICE_PROPS = (
    "ActiveState", "SubState", "Result", "ExecMainStatus",
    "ExecMainStartTimestamp", "ExecMainExitTimestamp", "MemoryCurrent", "MemoryPeak", "InvocationID",
)
TIMER_PROPS = ("ActiveState", "ActiveEnterTimestamp", "NextElapseUSecRealtime")


def meminfo(text: str) -> dict[str, int]:
    """/proc/meminfo에서 필요한 값만 KiB로 읽는다."""
    wanted = {"MemTotal", "MemAvailable", "SwapTotal", "SwapFree"}
    values: dict[str, int] = {}
    for line in text.splitlines():
        name, _, rest = line.partition(":")
        if name in wanted:
            parts = rest.split()
            if parts and parts[0].isdigit():
                values[name] = int(parts[0])
    return values


def parse_show(text: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in text.splitlines():
        key, sep, value = line.partition("=")
        if sep:
            result[key] = value
    return result


def _int_or_none(value: str | None) -> int | None:
    if value is None or not value.isdigit():
        return None
    number = int(value)
    # systemd는 값이 없을 때 2^64-1을 준다.
    return None if number >= 2**63 else number


def systemctl_show(unit: str, props: tuple[str, ...]) -> dict[str, str]:
    try:
        out = subprocess.run(
            ["systemctl", "show", unit, "--timestamp=unix", *[f"--property={p}" for p in props]],
            capture_output=True, text=True, timeout=10, check=False,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return {}
    return parse_show(out)


def unit_status(service: dict[str, str], timer: dict[str, str] | None) -> dict[str, Any]:
    status: dict[str, Any] = {
        "active": service.get("ActiveState"),
        "sub": service.get("SubState"),
        "result": service.get("Result"),
        "exit_status": _int_or_none(service.get("ExecMainStatus")),
        "started_at": _unix_to_iso(service.get("ExecMainStartTimestamp", "")),
        "finished_at": _unix_to_iso(service.get("ExecMainExitTimestamp", "")),
        "invocation_id": _invocation_id(service.get("InvocationID")),
        "memory_bytes": _int_or_none(service.get("MemoryCurrent")),
        "memory_peak_bytes": _int_or_none(service.get("MemoryPeak")),
    }
    if timer is not None:
        status["timer_active"] = timer.get("ActiveState")
        status["timer_started_at"] = _unix_to_iso(timer.get("ActiveEnterTimestamp", ""))
        status["next_run_at"] = _unix_to_iso(timer.get("NextElapseUSecRealtime", ""))
    return status


def _invocation_id(value: str | None) -> str | None:
    value = (value or "").strip().lower()
    return value if re.fullmatch(r"[0-9a-f]{32}", value) else None


def _unix_to_iso(value: str) -> str | None:
    """--timestamp=unix 값("@1733400000")을 ISO 시각으로."""
    value = value.strip()
    if value.startswith("@") and value[1:].isdigit():
        return datetime.fromtimestamp(int(value[1:]), UTC).isoformat()
    # 타이머의 NextElapseUSecRealtime은 --timestamp=unix를 따르지 않고 "Sat 2026-12-05 13:15:11 UTC"로 온다.
    if value.endswith(" UTC"):
        try:
            return datetime.strptime(value, "%a %Y-%m-%d %H:%M:%S UTC").replace(tzinfo=UTC).isoformat()
        except ValueError:
            return None
    return None


def collect() -> dict[str, Any]:
    memory = meminfo(_read("/proc/meminfo", ""))
    load = _read("/proc/loadavg", "").split()
    disk = os.statvfs("/")
    units = {}
    for name, unit, has_timer in UNITS:
        service = systemctl_show(f"{unit}.service", SERVICE_PROPS)
        timer = systemctl_show(f"{unit}.timer", TIMER_PROPS) if has_timer else None
        units[name] = unit_status(service, timer)
    return {
        "memory_kb": {
            "total": memory.get("MemTotal"), "available": memory.get("MemAvailable"),
            "swap_total": memory.get("SwapTotal"), "swap_free": memory.get("SwapFree"),
        },
        "load": [float(x) for x in load[:3]] if len(load) >= 3 else None,
        "disk_bytes": {"total": disk.f_blocks * disk.f_frsize, "free": disk.f_bavail * disk.f_frsize},
        "uptime_seconds": int(float((_read("/proc/uptime", "0").split() or ["0"])[0])),
        "units": units,
    }


def _read(path: str, default: str) -> str:
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except OSError:
        return default


def save(store: NoticeStore, snapshot: dict[str, Any]) -> None:
    """최신 상태 덮어쓰기, 그래프 이력 한 점 추가, 3일 지난 점 지우기를 DB 함수 하나로 한다."""
    store._request(
        "POST", "rpc/admin_record_server_status",
        headers={"Prefer": "return=minimal"},
        content=json.dumps({"p_snapshot": snapshot}),
    )


def main() -> int:
    ops = WorkerRun("status")
    try:
        store = NoticeStore(os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SECRET_KEY", ""))
    except ValueError:
        print("server status: invalid configuration", file=sys.stderr)
        return 1
    try:
        ops.stage = "snapshot_collect"
        snapshot = collect()
        ops.stage = "snapshot_save"
        save(store, snapshot)
    except Exception as exc:
        ops.fail(exc)
        ops.record(store)
        print(f"server status: {error_kind(exc)}", file=sys.stderr)
        return 1
    finally:
        store.close()
    print("server status: saved")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
