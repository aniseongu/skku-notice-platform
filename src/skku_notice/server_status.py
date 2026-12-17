"""서버 메모리·디스크·워커 상태를 모아 관리자 화면용 표(최신 한 줄 + 그래프 이력)에 남긴다.

/proc과 `systemctl show`만 읽는다. 다른 워커를 건드리거나 기다리지 않고, 실패해도 다음 실행에서 다시 쓴다.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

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


OUTAGE_AFTER = 3  # 연속 실패 횟수(1분 간격이라 약 3분)
RESEND_URL = "https://api.resend.com/emails"
STATE_FILE = "db-probe.json"


def probe_db(store: NoticeStore) -> bool | str:
    """DB REST가 응답하는지 싼 요청 하나로 본다(10초 제한). 저장 성공 여부와 따로 본다."""
    try:
        response = store.client.get(
            "platform_sources", params={"select": "id", "limit": "1"}, timeout=10,
        )
        if response.status_code == 402:
            return "restricted"   # 요금제(사용량) 제한: 장애가 아니라 다음 결제 주기에 풀린다
        return response.status_code < 500 and response.status_code != 429 and response.is_success
    except httpx.HTTPError:
        return False


def load_state(directory: str | None) -> dict[str, Any]:
    fresh: dict[str, Any] = {"failures": 0, "emailed": False, "since": None}
    if not directory:
        return fresh
    try:
        data = json.loads((Path(directory) / STATE_FILE).read_text(encoding="utf-8"))
        failures = data["failures"]
        since = data.get("since")
        if (
            not isinstance(failures, int) or isinstance(failures, bool) or failures < 0
            or not isinstance(data.get("emailed"), bool) or not (since is None or isinstance(since, str))
        ):
            return fresh
        if since is not None:
            datetime.fromisoformat(since)
        loaded: dict[str, Any] = {"failures": failures, "emailed": data["emailed"], "since": since}
        if data.get("restricted") is True:
            loaded["restricted"] = True
        return loaded
    except (OSError, ValueError, KeyError, TypeError):
        return fresh


def save_state(directory: str | None, state: dict[str, Any]) -> None:
    if not directory:
        return
    try:
        path = Path(directory) / STATE_FILE
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        print("server status: cannot write probe state", file=sys.stderr)


def advance(state: dict[str, Any], ok: bool, now: datetime) -> tuple[dict[str, Any], str | None]:
    """한 번의 점검 결과로 상태를 갱신하고 보낼 메일 종류("down", "up" 또는 None)를 돌려준다."""
    if ok:
        action = "up" if state["emailed"] else None
        return {"failures": 0, "emailed": False, "since": None}, action
    failures = state["failures"] + 1
    since = state["since"] or now.isoformat()
    action = None
    emailed = state["emailed"]
    if failures >= OUTAGE_AFTER and not emailed:
        action, emailed = "down", True
    return {"failures": failures, "emailed": emailed, "since": since}, action


def _kst(iso: str | None) -> str:
    try:
        moment = datetime.fromisoformat(iso or "")
    except ValueError:
        return "알 수 없음"
    return moment.astimezone(timezone(timedelta(hours=9))).strftime("%m월 %d일 %H:%M(한국 시간)")


def outage_mail(kind: str, since: str | None, now: datetime, restricted: bool = False) -> dict[str, str]:
    if kind == "down" and restricted:
        return {
            "subject": "[성공] Supabase 요금제 제한(402)",
            "text": (
                f"{_kst(since)}부터 Supabase가 HTTP 402(사용량 한도 제한)로 응답하고 있어요.\n"
                "서버 장애가 아니라 요금제 사용량 제한이에요. 다음 결제 주기가 시작되면 풀려요.\n"
                "그동안 수집·판정·푸시 워커는 요청을 멈추고 실패로 표시돼요."
            ),
        }
    if kind == "down":
        return {
            "subject": "[성공] DB 응답 없음",
            "text": (
                f"{_kst(since)}부터 Supabase DB(REST) 점검이 {OUTAGE_AFTER}번 연속 실패했어요.\n"
                "수집·판정·푸시 워커와 상태 저장이 모두 실패하고 있을 수 있어요.\n"
                "Supabase 대시보드에서 프로젝트 상태를 확인하고, 필요하면 관리 API로 재시작하세요."
            ),
        }
    try:
        minutes = int((now - datetime.fromisoformat(since or "")).total_seconds() // 60)
        duration = f"약 {minutes}분"
    except ValueError:
        duration = "알 수 없음"
    return {
        "subject": "[성공] DB 응답 복구",
        "text": f"Supabase DB가 다시 응답해요. 장애 시작: {_kst(since)}, 지속 시간: {duration}.",
    }


def send_mail(mail: dict[str, str]) -> bool:
    api_key = os.environ.get("RESEND_API_KEY", "")
    to = os.environ.get("FEEDBACK_NOTIFY_EMAIL", "")
    sender = os.environ.get("FEEDBACK_MAIL_FROM", "성공 <onboarding@resend.dev>")
    if not api_key or not to:
        print("server status: outage mail skipped (mail env missing)", file=sys.stderr)
        return False
    try:
        # 서버의 상태 워커 환경(.venv)에는 requests가 없어서 이미 쓰는 httpx로 보낸다.
        response = httpx.post(
            RESEND_URL,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={"from": sender, "to": [to], **mail},
            timeout=15,
        )
    except httpx.HTTPError:
        print("server status: outage mail failed", file=sys.stderr)
        return False
    if not 200 <= response.status_code < 300:
        print(f"server status: outage mail failed ({response.status_code})", file=sys.stderr)
        return False
    return True


def watch_db(store: NoticeStore, directory: str | None, now: datetime | None = None) -> None:
    """DB 점검 결과를 상태 파일에 쌓고, 장애가 이어지면 메일을 한 번, 복구되면 한 번 보낸다."""
    now = now or datetime.now(UTC)
    state = load_state(directory)
    probe = probe_db(store)
    new_state, action = advance(state, probe is True, now)
    restricted = probe == "restricted"
    if restricted:
        new_state["restricted"] = True
    if action:
        restricted = restricted and action == "down"
        since = state["since"] if action == "up" else new_state["since"]
        if send_mail(outage_mail(action, since, now, restricted)):
            pass
        elif action == "down":
            new_state["emailed"] = False  # 못 보냈으면 다음 점검에서 다시 시도한다
        else:
            new_state = {**state}  # 복구 메일을 못 보냈으면 상태를 유지해 다시 시도한다
    save_state(directory, new_state)


def main() -> int:
    ops = WorkerRun("status")
    try:
        store = NoticeStore(os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SECRET_KEY", ""))
    except ValueError:
        print("server status: invalid configuration", file=sys.stderr)
        return 1
    try:
        try:
            watch_db(store, os.environ.get("STATE_DIRECTORY"))
        except Exception as exc:  # 점검 실패가 상태 저장을 막지 않게 한다
            print(f"server status: probe error {type(exc).__name__}", file=sys.stderr)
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
