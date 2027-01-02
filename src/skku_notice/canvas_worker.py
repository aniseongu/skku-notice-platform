# ruff: noqa: E501  (한국어 문구와 상태 열 이름이 한 줄에 있다)
"""Read each user's iCampus (Canvas) deadlines with the user's own token and queue alerts.

The original service read one personal token and always reported "일정을 모두 확인하지 못했습니다" when any step
(course list, lecture contents session, modules, quizzes) failed, without saying which one. Here every
incomplete step records a plain reason on the token row, so the cause is visible in the logs and in the database.
Alerts are only queued here; the push worker (which holds the VAPID key) delivers them.
Never log tokens, ciphertext or exception texts that could carry them.
"""

import contextlib
import io
import logging
import os
import re
import sys
import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from datetime import time as day_time

from skku_notice import school_gateway
from skku_notice.byok_crypto import ByokCryptoError, decrypt_api_key
from skku_notice.canvas import CanvasError, read_canvas
from skku_notice.canvas_alerts import CanvasAlert, CanvasState, mark_sent, plan_alerts, problem_alert
from skku_notice.scheduled_collection import RESTRICTED_EXIT, NoticeStore, StoreError, SupabaseRestricted

MAX_USERS_PER_RUN = 20
MIN_GAP = timedelta(minutes=61)  # LearningX is launched at most once an hour per user
LEADS = [1440, 180]
SUMMARY_TIME = day_time(21, 0)
# 학교 쉼(school_rest)은 따르지 않는다: 사용자별 1시간 1회인 별도 서비스라 의도한 설계다.
# 서울 창구를 쓸 때의 상한. 3명 기준 하루 1,200~2,000건(수집·OCR의 9,600과 더해 12,000).
CANVAS_DAILY_LIMIT = 2400
# 유닛 제한 420초 안에 끝낸다: 이 뒤로는 새 사용자를 시작하지 않고, GATEWAY_SECONDS 뒤에는 보내지 않는다
# (마지막 창구 호출이 최악 100초).
START_SECONDS = 240
GATEWAY_SECONDS = 300
REJECTED_REASON = "토큰 거절"
REJECTED = "아이캠퍼스가 이 토큰을 받아 주지 않습니다. 토큰을 다시 등록해 주세요."
INCOMPLETE_TITLE = "아이캠퍼스 일정을 모두 확인하지 못했습니다"
INCOMPLETE_BODY = "잠시 뒤 다시 확인합니다. 아이캠퍼스에서도 확인할 수 있습니다"


def alert_kind(alert: CanvasAlert) -> str:
    """summary: the daily summary, problem: the connection broke, deadline: a reminder before a due time."""
    if alert.summary_day:
        return "summary"
    return "problem" if alert.title == "아이캠퍼스 연결이 끊겼습니다" else "deadline"


def summary_time_of(value: object) -> day_time:
    """The user's daily summary time (HH:MM or HH:MM:SS from the database); 21:00 when missing or invalid."""
    try:
        hour, minute = str(value).split(":")[:2]
        return day_time(int(hour), int(minute))
    except (ValueError, TypeError):
        return SUMMARY_TIME


def state_from_row(raw: dict | None) -> CanvasState:
    raw = raw or {}
    return CanvasState(
        notified=raw.get("notified") if isinstance(raw.get("notified"), dict) else {},
        summary_sent_on=raw.get("summary_sent_on"),
        problem=raw.get("problem"),
        initialized=bool(raw.get("initialized", False)),
        last_learningx_launch=raw.get("last_learningx_launch"),
        partial_summary_sent_on=raw.get("partial_summary_sent_on"),
    )


def state_to_row(state: CanvasState) -> dict:
    return {
        "notified": state.notified, "summary_sent_on": state.summary_sent_on,
        "partial_summary_sent_on": state.partial_summary_sent_on, "problem": state.problem,
        "initialized": state.initialized, "last_learningx_launch": state.last_learningx_launch,
    }


def safe_reason(text: str, token: str) -> str | None:
    """A short plain reason for the user and the logs. The token never appears in it."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    clean = " / ".join(dict.fromkeys(line.replace(token, "…") for line in lines))
    clean = re.sub(r"[\x00-\x1f\x7f]", " ", clean)
    return clean[:280] or None


class CanvasStore(NoticeStore):
    def tokens(self) -> list[dict]:
        return self._request(
            "GET",
            "user_canvas_tokens",
            params={
                "select": "user_id,ciphertext,state,last_run_at,last_ok_at,last_reason,summary_time,updated_at",
                "disabled_at": "is.null",
                "order": "last_run_at.asc.nullsfirst",
                "limit": str(MAX_USERS_PER_RUN),
            },
        ).json()

    def update(self, user_id: str, fields: dict) -> None:
        self._request("PATCH", "user_canvas_tokens", params={"user_id": f"eq.{user_id}"}, json=fields)

    def disable(self, user_id: str, updated_at: str | None, fields: dict) -> bool:
        """읽었을 때의 토큰에만 적용한다. updated_at은 토큰을 다시 등록할 때만 바뀐다(Edge Function byok)."""
        response = self._request(
            "PATCH", "user_canvas_tokens",
            params={"user_id": f"eq.{user_id}", "updated_at": f"eq.{updated_at}", "select": "user_id"},
            json=fields, headers={"Prefer": "return=representation"},
        )
        return bool(response.json())

    def has_problem_alert(self, user_id: str, updated_at: str | None) -> bool:
        """이 토큰을 등록한 뒤에 넣은 연결 끊김 알림이 있는지."""
        return bool(self._request("GET", "user_canvas_alerts", params={
            "select": "id", "user_id": f"eq.{user_id}", "kind": "eq.problem",
            "created_at": f"gte.{updated_at}", "limit": "1",
        }).json())

    def add_alerts(self, user_id: str, alerts: list) -> None:
        if alerts:
            rows = [
                {"user_id": user_id, "title": a.title[:180], "body": a.body[:600], "url": a.url,
                 "priority": a.priority, "kind": alert_kind(a)}
                for a in alerts
            ]
            self._request("POST", "user_canvas_alerts", json=rows, headers={"Prefer": "return=minimal"})


def process_user(store, master_key: str, row: dict, now: datetime, read=read_canvas) -> str:
    """One user. Returns ok, partial, rejected or error (never raises for one user's problem)."""
    user_id = row["user_id"]
    stamp = now.isoformat()
    try:
        token = decrypt_api_key(master_key, f"{user_id}:canvas", row["ciphertext"])
    except ByokCryptoError:
        store.disable(user_id, row.get("updated_at"), {"disabled_at": stamp, "error_at": stamp,
                                                       "last_error": "저장된 토큰을 읽지 못했습니다. 다시 등록해 주세요."})
        return "error"
    state = state_from_row(row.get("state"))
    incomplete = [False]
    log = io.StringIO()

    def reserve() -> bool:
        nonlocal state
        state = replace(state, last_learningx_launch=stamp)
        return True

    try:
        with contextlib.redirect_stderr(log):
            items = read(token, now, reserve_learningx=reserve, on_incomplete=lambda: incomplete.__setitem__(0, True))
    except CanvasError as exc:
        if str(exc) == REJECTED_REASON:
            state = replace(state, problem=state.problem or {"code": "token-rejected", "notifiedProblem": False})
            alert = problem_alert(state)
            # 알림을 먼저 넣고 끈다. 끄고 나서 저장에 실패하면 그 사용자는 다시 조회되지 않아 알림을 못 받는다.
            # 다시 돌 때 두 번 넣지 않게 이 토큰의 알림이 이미 있는지 본다. error_at 쓰기는 읽은 토큰이 그대로인지
            # 확인하는 것이다(그 직후 새로 등록하면 옛 토큰의 알림이 한 번 갈 수 있다. 토큰은 건드리지 않는다).
            if (alert and store.disable(user_id, row.get("updated_at"), {"error_at": stamp})
                    and not store.has_problem_alert(user_id, row.get("updated_at"))):
                store.add_alerts(user_id, [alert])
            state = replace(state, problem={"code": "token-rejected", "notifiedProblem": True})
            fields = {"disabled_at": stamp, "error_at": stamp, "last_error": REJECTED,
                      "last_reason": REJECTED_REASON, "last_run_at": stamp, "state": state_to_row(state)}
            # 그 사이 새 토큰이 등록됐으면 아무것도 바꾸지 않는다. 다음 실행이 새 토큰으로 읽는다.
            store.disable(user_id, row.get("updated_at"), fields)
            return "rejected"
        reason = safe_reason(f"아이캠퍼스 조회 실패: {exc}\n{log.getvalue()}", token)
        store.update(user_id, {"last_reason": reason, "last_run_at": stamp, "state": state_to_row(state)})
        print(f"canvas {user_id[:8]}: 실패 {reason}", flush=True)
        return "error"
    except Exception as exc:  # network and parsing errors of this one user must not stop the others
        reason = f"예상하지 못한 오류({type(exc).__name__})"
        store.update(user_id, {"last_reason": reason, "last_run_at": stamp, "state": state_to_row(state)})
        print(f"canvas {user_id[:8]}: {reason}", flush=True)
        return "error"

    alerts, next_state = plan_alerts(items, state, now, LEADS, summary_time_of(row.get("summary_time")))
    if incomplete[0]:
        alerts = [
            replace(a, title=INCOMPLETE_TITLE, body=INCOMPLETE_BODY) if a.summary_day else a
            for a in alerts
            if not a.summary_day or state.partial_summary_sent_on != a.summary_day
        ]
    if state.problem:
        next_state = replace(next_state, problem=None)
    send = state.initialized  # the first successful read only records what already exists
    queued = []
    for alert in alerts:
        next_state = mark_sent(next_state, alert, now)
        if incomplete[0] and alert.summary_day:
            next_state = replace(next_state, summary_sent_on=state.summary_sent_on, partial_summary_sent_on=alert.summary_day)
        if send:
            queued.append(alert)
    store.add_alerts(user_id, queued)
    reason = safe_reason(log.getvalue(), token) if incomplete[0] else None
    store.update(user_id, {"last_run_at": stamp, "last_ok_at": stamp, "last_reason": reason, "last_error": None,
                           "error_at": None, "state": state_to_row(next_state)})
    print(f"canvas {user_id[:8]}: 일정 {len(items)}개, 알림 {len(queued)}개"
          + (f", 일부만 확인({reason})" if incomplete[0] else ""), flush=True)
    return "partial" if incomplete[0] else "ok"


def last_try_failed(row: dict) -> bool:
    """The last attempt did not reach iCampus: success (ok or partial) writes last_ok_at = last_run_at.

    A rejected token is the user's problem, not an outage (registering again keeps both columns).
    """
    if row.get("last_reason") == REJECTED_REASON:
        return False
    try:
        return datetime.fromisoformat(row["last_ok_at"]) < datetime.fromisoformat(row["last_run_at"])
    except (KeyError, TypeError, ValueError):
        return True   # never succeeded


@contextlib.contextmanager
def gateway_warnings_to_journal():
    """process_user는 stderr를 사용자에게 보일 사유(last_reason)로 모은다. 창구 경고는 그 밖(journal)에 남긴다."""
    handler = logging.StreamHandler(sys.stderr)   # 가로채기 전의 stderr를 붙잡아 둔다
    school_gateway.LOGGER.addHandler(handler)
    try:
        yield
    finally:
        school_gateway.LOGGER.removeHandler(handler)


def run(store, master_key: str, now: datetime, read=read_canvas) -> dict[str, int]:
    counts = {"ok": 0, "partial": 0, "rejected": 0, "error": 0, "skipped": 0, "skipped_ok": 0}
    started = time.monotonic()
    with gateway_warnings_to_journal():
        for row in store.tokens():
            last = row.get("last_run_at")
            if last:
                try:
                    if now - datetime.fromisoformat(last) < MIN_GAP:
                        counts["skipped"] += 1
                        counts["skipped_ok"] += not last_try_failed(row)
                        continue
                except ValueError:
                    pass
            if school_gateway.configured() and time.monotonic() - started >= START_SECONDS:
                break   # 남은 사용자는 다음 실행이 먼저 한다(last_run_at이 오래된 순)
            counts[process_user(store, master_key, row, now, read)] += 1
    return counts


def exit_code(counts: dict[str, int]) -> int:
    """1 when nobody reached iCampus: now, and also while the failed users wait for their next try.

    Without the second part, the runs in between (all skipped) would show the worker as fine again.
    """
    reached = counts["ok"] + counts["partial"] + counts["rejected"] + counts["skipped_ok"]
    return 1 if (counts["error"] or counts["skipped"]) and not reached else 0


def gateway_limit() -> int:
    """SKKU_CANVAS_GATEWAY_LIMIT=0이면 아이캠퍼스만 창구를 끈다."""
    try:
        return int(os.environ.get("SKKU_CANVAS_GATEWAY_LIMIT") or CANVAS_DAILY_LIMIT)
    except ValueError:
        return CANVAS_DAILY_LIMIT


def main() -> int:
    master_key = os.environ.get("BYOK_MASTER_KEY", "")
    try:
        store = CanvasStore(os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SECRET_KEY", ""))
        try:
            with school_gateway.own_budget(gateway_limit(), GATEWAY_SECONDS):
                counts = run(store, master_key, datetime.now(UTC))
        finally:
            store.client.close()
    except SupabaseRestricted:
        return RESTRICTED_EXIT   # 402: 안내는 저장소가 한 번 찍는다
    except (ValueError, StoreError):
        print("Canvas worker configuration or store error", flush=True)
        return 1
    print("Canvas worker: " + " ".join(f"{k}={v}" for k, v in counts.items()), flush=True)
    return exit_code(counts)


if __name__ == "__main__":
    raise SystemExit(main())
