"""Judge external internship postings with each user's own Gemini key (BYOK), like the original service.

Only users who registered a key are processed, never with anyone else's key.
One batch of at most six postings per user per run, a daily cap per user, and errors
are recorded on the key row without any secret material.
"""

import functools
import hashlib
import os
import re
import sys
import time
from datetime import UTC, datetime, timedelta
from itertools import islice

from skku_notice.ai_models import cap_for
from skku_notice.ai_providers import make_client
from skku_notice.ai_users import build_user_ai, gather_rows, record_local_caps, used_today
from skku_notice.call_gate import gated_call
from skku_notice.gemini_client import worker_gemini_client
from skku_notice.grad_intern_facts import valid_reply
from skku_notice.grad_intern_sources import EXTRACTOR_VERSION
from skku_notice.intern_ai import BATCH, FACTS_BATCH, judge_internships
from skku_notice.scheduled_collection import RESTRICTED_EXIT, NoticeStore, StoreError, SupabaseRestricted
from skku_notice.school_ai import is_club_notice, judge_school_notices
from skku_notice.translate import translate_notice

DAILY_CALLS = 60
MAX_USERS_PER_RUN = 20
# 새 키 사용자의 밀린 공지를 빨리 채우려고, 한 실행에서 사용자당 같은 종류를 최대 이만큼 이어서 판정한다.
# 무료 Gemini 분당 한도를 넘지 않게 호출 사이에 쉬고, 서비스 제한 420초 안에 끝나도록 시간 예산을 둔다.
ROUNDS_PER_PHASE = 4
PACE_SECONDS = 5.0
# 마지막 Gemini 1회와 Groq 최대 2회(스키마 재요청 포함), 저장에 210초를 남긴다.
WORKER_BUDGET_SECONDS = 210.0
RUN_BUDGET_SECONDS = WORKER_BUDGET_SECONDS - 60  # 졸업요건 대기열도 매번 처리할 시간을 둔다.
# Groq 무료 키만 있는 사용자: 분당 토큰 한도(gpt-oss-20b 8,000) 안에 들게 2건씩, 본문은 2,000자까지 보내고
# 다음 묶음은 1분 창이 지난 뒤 보낸다. 6건을 한꺼번에 보내면 413(요청이 큼) 뒤
# 429(분당 한도)로 이어졌다(2026-11-13 로그).
GROQ_BATCH, GROQ_BODY_CHARS, GROQ_GAP_SECONDS = 2, 2000, 61.0
# 원본은 학년·학기·재학 상태·병역 5개만 Gemini에 보냈다.
# 사용자가 직접 적은 관심 분야 설명도 보내되 길이와 문자를 제한한다.
PROFILE_COLUMNS = (
    "programs", "year", "admission_year", "semester", "enrolled_semester", "enrollment_status",
    "military_service", "interests", "wants", "avoids",
)
# 참여 사업(joined_programs)은 묻지도 보내지도 않는다(사용자 지시 2026-11-12: 참여 여부는 중요하지 않다).
PROFILE_TEXT_LIMIT = 300
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def _clean_text(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(_CONTROL.sub("", value).split())[:PROFILE_TEXT_LIMIT]


def build_judge_profile(row: dict) -> dict:
    """Gemini에 보낼 프로필. 이름·학번·연락처는 이 표에 없고, 주관식은 데이터로만 전달한다."""
    profile: dict = {}
    majors = []
    for program in row.get("programs") or []:
        if isinstance(program, dict) and isinstance(program.get("college"), str):
            department = program.get("department")
            college = program["college"]
            label = f"{department} ({college})" if isinstance(department, str) else college
            majors.append(_clean_text(label))
    if majors:
        profile["majors"] = majors[:4]  # 첫 항목이 주전공, 나머지가 복수전공
    for key in ("year", "admission_year", "semester", "enrolled_semester", "enrollment_status",
                "military_service"):
        if row.get(key) is not None:
            profile[key] = row[key]
    for key, name in (("interests", "interests"), ("wants", "wants"), ("avoids", "does_not_want")):
        text = _clean_text(row.get(key))
        if text:
            profile[name] = text
    return profile
REJECTED_CODES = {400, 401, 403}


class _Failed:
    """조회 실패 표지: 대체 값은 이번 호출에만 쓰고 실행 캐시에는 넣지 않는다."""

    def __init__(self, value):
        self.value = value


class JudgeStore(NoticeStore):
    dormant_users: frozenset[str] = frozenset()

    @property
    def _memo(self) -> dict:
        # 한 실행 안에서 같은 사용자의 키·설정·프로필을 다시 읽지 않는다(키를 고치면 그 사용자 것을 비운다).
        return self.__dict__.setdefault("_memo_rows", {})

    def _memoized(self, kind: str, user_id: str, load):
        """한 실행 안의 캐시. load가 _Failed를 주면(조회 실패) 그 값만 쓰고 저장하지 않는다."""
        slot = (kind, user_id)
        if slot not in self._memo:
            value = load()
            if isinstance(value, _Failed):
                return value.value
            self._memo[slot] = value
        return self._memo[slot]

    def _forget_keys(self, user_id: str) -> None:
        for kind in ("key", "ai_keys"):
            self._memo.pop((kind, user_id), None)

    def load_dormant_users(self) -> None:
        """Replace the previous run's snapshot, including the empty fallback on lookup failure."""
        self.dormant_users = self.dormant_user_ids()

    def _active_rows(self, table: str, params: dict[str, str], limit: int) -> list[dict]:
        rows = self._paged_rows(table, params)
        return list(islice((row for row in rows if row["user_id"] not in self.dormant_users), limit))

    def keys(self) -> list[dict]:
        return self._active_rows(
            "user_byok_keys",
            {
                "select": "user_id,ciphertext,model,used_on,used_today,last_error,error_at",
                "disabled_at": "is.null",
                "order": "user_id",
            },
            MAX_USERS_PER_RUN,
        )

    # Groq 키와 AI 설정. 표가 없는 환경이면 비어 있는 것으로 읽어 Gemini 동작을 그대로 둔다.
    def ai_key_users(self) -> list[str]:
        try:
            rows = self._active_rows("user_ai_keys", {
                "select": "user_id", "disabled_at": "is.null", "order": "user_id,provider",
            }, MAX_USERS_PER_RUN)
        except StoreError:
            return []
        return list(dict.fromkeys(r["user_id"] for r in rows))

    def ai_keys_for(self, user_id: str) -> list[dict]:
        def load():
            try:
                return self._request("GET", "user_ai_keys", params={
                    "user_id": f"eq.{user_id}",
                    "select": "provider,ciphertext,model,disabled_at,used_on,used_today,last_error,error_at",
                }).json()
            except SupabaseRestricted:
                raise
            except StoreError:
                return _Failed([])
        return self._memoized("ai_keys", user_id, load)

    def preferences(self, user_id: str) -> dict | None:
        def load():
            try:
                rows = self._request("GET", "user_ai_preferences", params={
                    "user_id": f"eq.{user_id}", "select": "ai_enabled,routing_mode,manual_provider"}).json()
            except SupabaseRestricted:
                raise
            except StoreError:
                return _Failed(None)
            return rows[0] if rows else None
        return self._memoized("prefs", user_id, load)

    def update_ai_key(self, user_id: str, provider: str, fields: dict) -> None:
        params = {"user_id": f"eq.{user_id}", "provider": f"eq.{provider}"}
        self._request("PATCH", "user_ai_keys", params=params, json=fields)
        self._forget_keys(user_id)

    def profile(self, user_id: str) -> dict:
        def load():
            params = {"user_id": f"eq.{user_id}", "select": ",".join(PROFILE_COLUMNS)}
            rows = self._request("GET", "user_profiles", params=params).json()
            return build_judge_profile(rows[0] if rows else {})
        return self._memoized("profile", user_id, load)

    def _queue_rpc(self, name: str, limit: int, **params):
        return self._request("POST", f"rpc/{name}", json={
            "p_limit": limit, "p_dormant_users": sorted(self.dormant_users), **params,
        }).json()

    # 상태 폴더가 있을 때만 바뀐 것이 없는 호출을 건너뛴다(없으면 언제나 부른다).
    state_dir: str | None = None

    def _table_mark(self, table: str, column: str, **filters: str) -> list:
        """표의 건수와 가장 늦은 시각(행 하나만 받는다)."""
        result = self._request("GET", table, params={
            "select": column, "order": f"{column}.desc", "limit": "1", **filters,
        }, headers={"Prefer": "count=exact"})
        return [int(result.headers["content-range"].rsplit("/", 1)[1]), result.json()]

    def _gate_signature(self, name: str) -> list:
        rows = lambda table, columns, order, **f: list(self._paged_rows(  # noqa: E731
            table, {"select": columns, "order": order, **f}))
        parts = [
            sorted(self.dormant_users),
            self._request("POST", "rpc/notice_feed_signature", json={}).json(),
            self._table_mark("user_notice_judgments", "updated_at"),
            self._table_mark("user_notice_graduation_assessments", "updated_at"),
            self._table_mark("user_source_subscriptions", "created_at"),
            rows("platform_sources", "id,external", "id"),
        ]
        if name == "reuse":
            parts.append(self._table_mark("user_notice_translations", "updated_at"))
        else:
            parts += [
                self._table_mark("user_notice_summaries", "created_at"),
                self._table_mark("platform_ocr_cache", "processed_at"),
                self._table_mark("platform_notice_images", "notice_id", status="eq.ready"),
                rows("user_profiles", "user_id,updated_at,onboarded_at", "user_id"),
                rows("user_byok_keys", "user_id", "user_id", disabled_at="is.null"),
                rows("user_ai_keys", "user_id,provider", "user_id,provider", disabled_at="is.null"),
            ]
        return parts

    def _gated(self, name: str, call) -> int:
        return gated_call(self.state_dir, name, datetime.now(UTC),
                          lambda: self._gate_signature(name), call, errors=(StoreError,))

    def reuse_duplicates(self, limit: int = 200) -> int:
        """같은 공지의 사본에 있는 판정·번역·졸업요건을 대표 글에 복사한다(AI를 다시 부르지 않는다)."""
        return self._gated("reuse", lambda: (int(self._queue_rpc("reuse_duplicate_ai", limit) or 0), True))

    def enqueue_graduation(self, limit: int) -> int:
        def call() -> tuple[int, bool]:
            total = int(self._queue_rpc("enqueue_graduation_assessments", limit) or 0)
            try:  # 판정 뒤에 요약이 생긴 글을 다시 판정한다(함수가 아직 없으면 건너뛴다)
                total += int(self._queue_rpc("requeue_graduation_after_summary", 3) or 0)
            except StoreError:
                return total, False
            return total, True
        return self._gated("enqueue", call)

    def requeue_stale(self, ruleset: str, limit: int) -> int:
        """규칙 버전이 바뀐 뒤 옛 판정을 조금씩 새 규칙으로 다시 만든다(자동 갱신).
        사용자가 아무것도 하지 않아도 새 문장으로 바뀐다. 한 번에 조금씩만 대기로 돌려
        화면에서 판정이 사라지는 시간을 짧게 하고, 대기로 돌린 건은 같은 실행에서 바로 처리한다.
        각 사용자의 판정은 그 사용자의 키로만 다시 만든다."""
        return self._requeue_ready({"ruleset_version": f"neq.{ruleset}"}, limit)

    def requeue_retryable(self, older_than_hours: int, limit: int) -> int:
        """한도나 장애로 AI 없이 끝난 판정을 시간이 지난 뒤 다시 시도한다(화면의 "내일 다시 확인해요").
        다시 한도에 걸리면 완료 시각이 새로 찍혀 다시 기다린다. 쓰는 것은 그 사용자의 키뿐이다."""
        cutoff = (datetime.now(UTC) - timedelta(hours=older_than_hours)).isoformat()
        filters = {"ai_status": "in.(limit,unavailable)", "assessed_at": f"lt.{cutoff}"}
        return self._requeue_ready(filters, limit)

    def _requeue_ready(self, filters: dict[str, str], limit: int) -> int:
        rows = self._active_rows("user_notice_graduation_assessments", {
            **filters, "status": "eq.READY",
            "select": "user_id,notice_id", "order": "assessed_at,user_id,notice_id",
        }, max(1, limit))
        now = datetime.now(UTC).isoformat()
        for row in rows:
            where = {"user_id": f"eq.{row['user_id']}", "notice_id": f"eq.{row['notice_id']}",
                     "status": "eq.READY"}
            self._request("PATCH", "user_notice_graduation_assessments", params=where,
                          json={"status": "PENDING", "requested_at": now})
        return len(rows)

    def graduation_requests(self, limit: int) -> list[dict]:
        return self._queue_rpc("list_graduation_requests", limit)

    def key_for(self, user_id: str) -> dict | None:
        def load():
            rows = self._request("GET", "user_byok_keys", params={
                "user_id": f"eq.{user_id}",
                "select": "ciphertext,model,disabled_at,used_on,used_today,last_error,error_at"}).json()
            return rows[0] if rows else None
        return self._memoized("key", user_id, load)

    def assessment(self, user_id: str, notice_id: str) -> dict | None:
        rows = self._request("GET", "user_notice_graduation_assessments", params={
            "user_id": f"eq.{user_id}", "notice_id": f"eq.{notice_id}",
            "select": "input_hash,ruleset_version,extractor_version,ai_status,model,facts"}).json()
        return rows[0] if rows else None

    def cached_ai_facts(self, user_id: str, notice_id: str, text_hash: str, version: str) -> dict | None:
        """같은 공고 글과 추출기 버전이면 이 사용자가 이미 뽑은 사실을 다시 쓴다.
        다른 사용자의 키로 뽑은 결과는 쓰지 않는다."""
        try:
            params = {"user_id": f"eq.{user_id}", "notice_id": f"eq.{notice_id}",
                      "text_hash": f"eq.{text_hash}", "extractor_version": f"eq.{version}",
                      "select": "reply", "limit": "1"}
            rows = self._request("GET", "platform_notice_ai_facts", params=params).json()
        except StoreError:
            return None  # 표가 아직 없으면 캐시 없이 동작한다
        reply = rows[0].get("reply") if rows else None
        return reply if isinstance(reply, dict) else None

    def save_ai_facts(self, user_id: str, notice_id: str, text_hash: str, version: str,
                      reply: dict, model: str) -> None:
        try:
            conflict = {"on_conflict": "user_id,notice_id,text_hash,extractor_version"}
            row = {"user_id": user_id, "notice_id": notice_id, "text_hash": text_hash,
                   "extractor_version": version, "reply": reply, "model": model}
            self._request("POST", "platform_notice_ai_facts", params=conflict, json=[row],
                          headers={"Prefer": "resolution=ignore-duplicates,return=minimal"})
        except StoreError:
            pass

    def needs_graduation_facts(self, user_id: str) -> bool:
        """졸업요건(학과·3품 인턴십)을 아직 확인하는 사용자인지.
        enqueue_graduation_assessments와 같은 기준이다."""
        try:
            rows = self._request("GET", "user_profiles", params={
                "user_id": f"eq.{user_id}", "limit": "1",
                "select": "programs,onboarded_at,dept_internship_done,university_3p_internship_done,"
                          "university_3p_internship_selected"}).json()
        except StoreError:
            return False
        row = rows[0] if rows else {}
        if not row.get("onboarded_at"):
            return False
        programs = row.get("programs") or []
        first = programs[0] if programs and isinstance(programs[0], dict) else {}
        software = (first.get("college") == "소프트웨어융합대학"
                    and first.get("department") == "소프트웨어학과"
                    and row.get("dept_internship_done") is not True)
        three_p = (row.get("university_3p_internship_done") is not True
                   and row.get("university_3p_internship_selected") is not False)
        return software or three_p

    def save_assessment(self, row: dict) -> None:
        self._request(
            "POST", "user_notice_graduation_assessments", params={"on_conflict": "user_id,notice_id"},
            json=[row], headers={"Prefer": "resolution=merge-duplicates,return=minimal"})

    def pending(self, user_id: str) -> list[dict]:
        body = {"p_user_id": user_id, "p_limit": BATCH}
        return self._request("POST", "rpc/list_byok_pending", json=body).json()

    def pending_school(self, user_id: str) -> list[dict]:
        body = {"p_user_id": user_id, "p_limit": BATCH}
        return self._request("POST", "rpc/list_byok_pending_school", json=body).json()

    def pending_translation(self, user_id: str) -> list[dict]:
        return self._request(
            "POST", "rpc/list_byok_pending_translation", json={"p_user_id": user_id, "p_limit": 3}
        ).json()

    def save_translation(self, row: dict) -> None:
        self._request("POST", "user_notice_translations", params={"on_conflict": "user_id,notice_id"},
                      json=[row], headers={"Prefer": "resolution=merge-duplicates,return=minimal"})

    def save_judgments(self, rows: list[dict]) -> None:
        if rows:
            self._request(
                "POST",
                "user_notice_judgments",
                params={"on_conflict": "user_id,notice_id"},
                json=rows,
                headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            )

    def update_key(self, user_id: str, fields: dict) -> None:
        self._request("PATCH", "user_byok_keys", params={"user_id": f"eq.{user_id}"}, json=fields)
        self._forget_keys(user_id)


# 고른 모델이 과부하(500·503·504)일 때만 차례로 시도하는 대체 모델. 키 거부는 대체하지 않는다.
FALLBACK_MODELS = ("gemini-3.5-flash-lite", "gemini-2.5-flash-lite")
OVERLOADED = {500, 503, 504}


class _RecordingClient:
    """Wraps the Gemini client so the worker can tell a rejected key from a transient failure."""

    def __init__(self, inner, can_retry=lambda: True):
        self.can_retry = can_retry
        self.models = self
        self._inner = inner
        self.error_code: int | None = None
        self.failed = False

    def generate_content(self, **kwargs):
        try:
            return self._inner.models.generate_content(**kwargs)
        except Exception as exc:
            code = getattr(exc, "code", None)
            if code in OVERLOADED:
                for model in FALLBACK_MODELS:
                    if not self.can_retry():
                        break
                    if model == kwargs.get("model"):
                        continue
                    try:
                        return self._inner.models.generate_content(**{**kwargs, "model": model})
                    except Exception:  # noqa: BLE001 - 대체 모델도 안 되면 처음 오류를 낸다
                        continue
            self.failed = True
            self.error_code = code if isinstance(code, int) else None
            raise


def judge_split(judge, items: list[dict], model, profile, client, can_retry=lambda: True) -> dict:
    """한 묶음이 업체의 분당 토큰 한도보다 커서(413) 모든 후보가 거절하면 반으로 나눠 다시 보낸다.

    Groq 무료는 요청 하나의 크기에도 한도가 있어 긴 공지 여섯 개를 묶으면 거절된다.
    한 건까지 줄여도 거절되는 글은 이번에 건너뛴다(다른 글의 결과는 살린다).
    다른 오류는 나누지 않고 그대로 둔다."""
    found = judge(items, model, "routed", profile=profile, client=client)
    if found or len(items) < 2 or not (client.failed and client.error_code == 413):
        return found
    middle = len(items) // 2
    merged: dict = {}
    for part in (items[:middle], items[middle:]):
        if not can_retry():
            break
        merged.update(judge_split(judge, part, model, profile, client, can_retry))
        if client.failed and client.error_code != 413:
            return merged   # 413이 아닌 오류(키 거부, 한도)는 더 두드리지 않는다
    if merged and client.error_code == 413:
        client.failed = False   # 일부는 받았다. 너무 큰 글만 다음 실행으로 남긴다
    return merged


def run_judging(
    store: JudgeStore, master_key: str, now: datetime, client_factory=worker_gemini_client,
    sleep=time.sleep, clock=time.monotonic, provider_factory=make_client,
) -> dict[str, int]:
    counts = {"users": 0, "judged": 0, "translated": 0, "translation_failed": 0,
              "rejected": 0, "limited": 0, "errors": 0, "dup_reused": 0}
    today = now.astimezone(UTC).date().isoformat()
    deadline = clock() + RUN_BUDGET_SECONDS

    def can_start(delay=0):
        return clock() + delay < deadline

    load_dormant_users = getattr(store, "load_dormant_users", None)
    if load_dormant_users:
        load_dormant_users()
    reuse = getattr(store, "reuse_duplicates", None)
    if reuse:
        try:
            counts["dup_reused"] = reuse()
        except StoreError:  # 함수가 아직 없거나 실패해도 판정은 계속한다
            print("사본 AI 결과 재사용을 건너뛰었어요", file=sys.stderr, flush=True)
    for user_id, gemini_row in _users(store):
        if not can_start() or getattr(store, "restricted", False):
            break
        rows = gather_rows(store, user_id, gemini_row)
        if rows and all(used_today(r, today) >= cap_for(name, DAILY_CALLS) for name, r in rows.items()):
            counts["limited"] += 1
            record_local_caps(store, user_id, today, rows)
            continue
        if not rows:
            continue
        pending = store.pending(user_id)
        school = store.pending_school(user_id)
        translations = store.pending_translation(user_id)
        if not pending and not school and not translations:
            continue
        counts["users"] += 1
        ai = build_user_ai(store, master_key, user_id, rows, today, now, DAILY_CALLS,
                           gemini_client_for=lambda key: _RecordingClient(client_factory(key), can_start),
                           provider_client_for=provider_factory, counts=counts)
        if not ai.candidates:
            continue  # 키를 못 읽었다(오류로 셈). 판정은 다음 실행으로 미룬다(코드 기반 경로는 그대로)
        client = ai.client
        club_profile = store.profile(user_id)
        # 입학 연도는 동아리 판정에만 보낸다(다른 판정의 저장 지문이 바뀌지 않게).
        profile = {k: v for k, v in club_profile.items() if k != "admission_year"}
        # 성균관대 공지를 인턴 공고보다 먼저 판정한다(사용자 규칙, 2026-12-05).
        # 한도가 모자라면 학교 공지가 먼저 끝나고, 새 학교 공지는 실행마다 대기 중인 인턴 공고보다 앞에 선다.
        # 졸업요건을 확인하는 사용자면 인턴 공고 판정 호출이 졸업요건 사실도 함께 뽑는다(호출 하나로 합침).
        wants_facts = bool(getattr(store, "needs_graduation_facts", lambda _u: False)(user_id))
        # 동아리 글은 학교 공지·인턴 공고 뒤에 판정한다. 대기열은 학교 공지가 앞이라
        # 첫 조회가 가득 차지 않았으면 동아리 글도 다 들어 있고, 가득 찼으면 그때 다시 읽는다.
        def school_rows(uid, club=False, rows=None):
            rows = store.pending_school(uid) if rows is None else rows
            return [row for row in rows if is_club_notice(row["notice_id"]) is club]

        phases = (
            (school_rows(user_id, rows=school), judge_school_notices, school_rows),
            (pending, judge_internships, store.pending),
            (school_rows(user_id, True, school) if len(school) < BATCH else None,
             judge_school_notices, functools.partial(school_rows, club=True)),
        )
        calls = 0
        school_cut = False   # 학교 공지 판정이 실행 시간·묶음 상한으로 끊겼는지(판정할 것이 더 있었는지)
        for first_batch, judge, refill in phases:
            if not can_start(PACE_SECONDS if calls else 0):
                break
            # 학교 공지가 상한 때문에 이번 실행에서 다 끝나지 않았으면 외부 공고는 다음 실행으로 미룬다
            # (학교 공지가 늘 앞에 선다). AI가 빈 결과만 주는 학교 공지는 외부 공고를 막지 않는다.
            if judge is judge_internships and school_cut and refill_school_left(store, user_id):
                break
            batch = refill(user_id) if first_batch is None and not ai.capped() else first_batch
            for round_no in range(ROUNDS_PER_PHASE):
                if round_no:
                    if not can_start():
                        school_cut = judge is judge_school_notices
                        break
                    batch = refill(user_id)
                if not batch or ai.capped():
                    break
                if not can_start(PACE_SECONDS if calls else 0):
                    break
                if calls:
                    sleep(PACE_SECONDS)
                calls += 1
                items = [{"id": p["notice_id"], "title": p["title"], "body": p["body"]} for p in batch]
                only_groq = all(c.provider == "groq" for c in ai.candidates)
                if only_groq:
                    items = [{**item, "body": (item["body"] or "")[:GROQ_BODY_CHARS]} for item in items]
                # 졸업요건을 확인하는 사용자의 인턴 공고는 판정 호출이 졸업요건 사실도 함께 받는다
                # (호출 하나로 합침). 모든 글의 사실이 이미 캐시에 있으면
                # (졸업요건 워커가 먼저 뽑았으면) 판정만 받는다.
                merged = (judge is judge_internships and wants_facts
                          and not facts_all_cached(store, user_id, batch))
                call = functools.partial(judge_internships, facts=True) if merged else judge
                size = GROQ_BATCH if only_groq else len(items) or 1
                if merged:
                    size = min(size, FACTS_BATCH)
                gap = GROQ_GAP_SECONDS if only_groq else PACE_SECONDS
                chunks = [items[i:i + size] for i in range(0, len(items), size)]
                found = {}
                out_of_time = False   # 실행 시간 예산 때문에 멈췄으면 받은 것만 저장하고 이 단계를 끝낸다
                for number, chunk in enumerate(chunks):
                    if number:
                        if ai.capped():
                            break   # 오늘 한도를 다 썼다. 이미 받은 판정은 아래에서 저장한다
                        if not can_start(gap):
                            out_of_time = True
                            school_cut = school_cut or judge is judge_school_notices
                            break   # 남은 글은 판정이 저장되지 않아 다음 실행에서 이어진다
                        sleep(gap)
                    if not can_start():
                        out_of_time = True
                        break
                    used_profile = club_profile if is_club_notice(chunk[0]["id"]) else profile
                    part = judge_split(call, chunk, ai.primary_model, used_profile, client, can_start)
                    if merged and not part and not client.failed and not ai.capped():
                        # 합친 답이 잘리거나 모양이 틀렸으면 판정만 다시 받는다(판정을 잃지 않게).
                        # 다시 보낼 때도 업체 간격과 남은 시간을 지킨다.
                        if not can_start(gap):
                            out_of_time = True
                            break
                        sleep(gap)
                        if not can_start():
                            out_of_time = True
                            break
                        part = judge_split(judge_internships, chunk, ai.primary_model, profile,
                                           client, can_start)
                    found.update(part)
                    if client.failed:
                        break
                ai.settle(store, now, counts)
                if client.failed and not found:
                    break
                store.save_judgments(
                    [
                        {
                            "user_id": user_id,
                            "notice_id": key,
                            "verdict": j.verdict,
                            "reason": j.reason[:300],
                            "model": client.model or j.model,
                            "summary": j.summary,
                            "deadline": j.deadline,
                            "deadline_kind": j.deadline_kind,
                            "deadline_checked": judge is judge_school_notices,
                        }
                        for key, j in found.items()
                    ]
                )
                counts["judged"] += len(found)
                if merged:
                    counts["facts_saved"] = counts.get("facts_saved", 0) + save_joined_facts(
                        store, user_id, batch, found, client.model, truncated=only_groq)
                if client.failed or out_of_time:
                    break   # 앞 묶음에서 받은 판정은 저장했다. 이 사용자는 다음 실행에서 이어 간다
                # 가득 차지 않았거나 하나도 못 받았으면 더 이을 것이 없다.
                if len(batch) < BATCH or not found:
                    break
            else:
                school_cut = judge is judge_school_notices   # 묶음 상한까지 다 썼다
            if client.failed:
                break
        if client.failed:
            continue
        for item in translations:
            if not can_start() or ai.capped():
                break
            translated = translate_notice(
                item["title"], item.get("body"), ai.primary_model, "routed", client=client
            )
            ai.settle(store, now, counts)
            if client.failed:
                break
            store.save_translation({"user_id": user_id, "notice_id": item["notice_id"],
                                    "title": translated[0] if translated else None,
                                    "body": translated[1] if translated else None,
                                    "model": client.model or ai.primary_model,
                                    "attempts": item["attempts"] + 1, "updated_at": now.isoformat()})
            counts["translated" if translated else "translation_failed"] += 1
    return counts


def facts_all_cached(store, user_id: str, batch: list[dict]) -> bool:
    """묶음의 모든 글에 이 사용자의 쓸 수 있는 졸업요건 사실이 이미 캐시에 있는지."""
    lookup = getattr(store, "cached_ai_facts", None)
    if lookup is None or not batch:
        return False
    for row in batch:
        text_hash = hashlib.md5(f"{row['title']}|{row.get('body') or ''}".encode()).hexdigest()
        if not valid_reply(lookup(user_id, row["notice_id"], text_hash, EXTRACTOR_VERSION)):
            return False
    return True


def save_joined_facts(store, user_id: str, batch: list[dict], found: dict, model: str | None, *,
                      truncated: bool) -> int:
    """판정과 함께 뽑은 졸업요건 사실을 그 사용자의 사실 캐시에 넣는다(졸업요건 워커가 AI를 다시 부르지 않게).

    캐시 키는 졸업요건 워커와 같은 md5(제목|본문)다
    (list_byok_pending과 list_graduation_requests의 본문이 같다).
    Groq용으로 본문을 잘라 보냈으면 잘린 뒤의 사실을 놓쳤을 수 있으니 넣지 않는다(워커가 따로 묻는다)."""
    saved = 0
    by_id = {row["notice_id"]: row for row in batch}
    for notice_id, judgment in found.items():
        row = by_id.get(notice_id)
        facts = getattr(judgment, "facts", None)
        body = (row or {}).get("body") or ""
        if row is None or not isinstance(facts, dict) or (truncated and len(body) > GROQ_BODY_CHARS):
            continue
        text_hash = hashlib.md5(f"{row['title']}|{body}".encode()).hexdigest()
        store.save_ai_facts(user_id, notice_id, text_hash, EXTRACTOR_VERSION, facts, model or judgment.model)
        saved += 1
    return saved


def refill_school_left(store, user_id: str) -> bool:
    """판정을 기다리는 학교 공지가 아직 남았는지. 조회가 실패하면 남은 것으로 보고 외부 공고를 미룬다."""
    try:
        return any(not is_club_notice(row["notice_id"]) for row in store.pending_school(user_id))
    except StoreError:
        return True


def _users(store) -> list[tuple[str, dict | None]]:
    """AI 키가 있는 사용자: Gemini 키 행과 Groq만 가진 사용자. Gemini 행이 없으면 None."""
    users: dict[str, dict | None] = {row["user_id"]: row for row in store.keys()}
    extra = getattr(store, "ai_key_users", None)
    for user_id in (extra() if extra else []):
        users.setdefault(user_id, None)
    return list(users.items())[:MAX_USERS_PER_RUN]


def main() -> int:
    master_key = os.environ.get("BYOK_MASTER_KEY", "")
    store = None
    try:
        store = JudgeStore(os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SECRET_KEY", ""))
        store.state_dir = os.environ.get("STATE_DIRECTORY")
        try:
            deadline = time.monotonic() + WORKER_BUDGET_SECONDS
            counts = run_judging(store, master_key, datetime.now(UTC))
            from skku_notice.grad_intern_service import run_graduation

            try:
                counts.update(run_graduation(store, master_key, datetime.now(UTC), deadline=deadline))
            except StoreError:
                # 졸업요건 표가 아직 없는 환경이어도 기존 판정 결과와 종료 코드는 그대로 둔다.
                print("졸업요건 요청 처리를 건너뛰었어요", flush=True)
        finally:
            store.close()
    except (ValueError, StoreError):
        if store is not None and getattr(store, "restricted", False):
            return RESTRICTED_EXIT   # 402: 실패(75)로 끝내 OnSuccess 연쇄를 멈춘다
        # Never include exception text: it may carry request details.
        print("BYOK worker configuration or store error", flush=True)
        return 1
    if getattr(store, "restricted", False):
        return RESTRICTED_EXIT
    print("BYOK worker: " + " ".join(f"{k}={v}" for k, v in counts.items()), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
