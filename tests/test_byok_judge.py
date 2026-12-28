# ruff: noqa: E501  (모의 Gemini 답변 문자열이 한 줄에 있다)
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from skku_notice import byok_judge as judge
from skku_notice import intern_ai as judge_intern
from skku_notice.byok_crypto import b64encode, encrypt_api_key

MASTER = b64encode(b"k" * 32)
NOW = datetime(2026, 11, 7, 12, 0, tzinfo=UTC)
GOOD = "AIza" + "G" * 35
ITEMS = [{"notice_id": "ext/1", "title": "[회사] 개발 인턴", "body": "서버 개발"}]


@pytest.fixture(autouse=True)
def no_pacing(monkeypatch):
    monkeypatch.setattr(judge, "PACE_SECONDS", 0)


def key_row(user, secret=GOOD, used_today=0, used_on="2026-11-07"):
    return {
        "user_id": user,
        "ciphertext": encrypt_api_key(MASTER, user, secret, b"i" * 12),
        "model": "gemini-3.1-flash-lite",
        "used_on": used_on,
        "used_today": used_today,
    }


class FakeStore:
    def __init__(self, rows, pending=ITEMS, profile=None, school=()):
        self.rows, self._pending, self._profile = rows, pending, profile or {"year": 3}
        self._school = list(school)
        self.translations = []
        self.translation_rows = []
        self.saved, self.updates, self.pending_calls = [], [], []

    def keys(self):
        return self.rows

    def pending(self, user_id):
        self.pending_calls.append(user_id)
        done = {row["notice_id"] for row in self.saved if row["user_id"] == user_id}   # 운영 DB처럼 판정된 글은 빠진다
        return [item for item in self._pending if item["notice_id"] not in done]

    def pending_school(self, user_id):
        done = {row["notice_id"] for row in self.saved if row["user_id"] == user_id}   # 운영 DB처럼 판정된 글은 빠진다
        return [item for item in self._school if item["notice_id"] not in done]

    def pending_translation(self, user_id):
        return self.translations

    def save_translation(self, row):
        self.translation_rows.append(row)

    def profile(self, user_id):
        return self._profile

    def save_judgments(self, rows):
        self.saved.extend(rows)

    def update_key(self, user_id, fields):
        self.updates.append((user_id, fields))


class FakeModels:
    def __init__(self, outcome):
        self.outcome, self.calls = outcome, []

    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class FakeClient:
    def __init__(self, outcome):
        self.models = FakeModels(outcome)


class Reply:
    def __init__(self, text):
        self.text = text


class ApiError(Exception):
    def __init__(self, code):
        super().__init__(f"HTTP {code}")
        self.code = code


def factory(outcome, keys_seen=None):
    def make(api_key):
        if keys_seen is not None:
            keys_seen.append(api_key)
        return FakeClient(outcome)

    return make


def test_judges_with_the_users_own_key_and_saves_per_user_results():
    seen = []
    reply = Reply('{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}')
    store = FakeStore([key_row("user-a")])
    counts = judge.run_judging(store, MASTER, NOW, factory(reply, seen))
    assert seen == [GOOD]
    assert counts["judged"] == 1
    assert store.saved == [
        {"user_id": "user-a", "notice_id": "ext/1", "verdict": "relevant",
         "reason": "서버 개발 직무예요", "model": "gemini-3.1-flash-lite", "summary": None,
         "deadline": None, "deadline_kind": None, "deadline_checked": False}
    ]
    cleared = {"used_on": "2026-11-07", "used_today": 1, "last_error": None, "error_at": None}
    assert store.updates[-1][1] == cleared


@pytest.mark.parametrize("snapshot_fails", [False, True], ids=["refresh", "rpc-failure"])
def test_worker_skips_dormant_users_before_caps_and_refreshes_the_snapshot(snapshot_fails, capsys):
    dormant, active = "dormant", "notification-only"
    snapshots = [[dormant], []]
    skipped_prefix = [{"user_id": f"asleep-{i:02}"} for i in range(judge.MAX_USERS_PER_RUN)]
    snapshots[0].extend(row["user_id"] for row in skipped_prefix)
    keys = [*skipped_prefix, key_row(dormant), key_row(active)]
    items = ITEMS.copy()
    saved, pending_calls, queue_calls = [], [], []
    store = judge.JudgeStore.__new__(judge.JudgeStore)

    def request(method, path, *, params=None, json=None, **kwargs):
        if path == "rpc/dormant_user_snapshot":
            snapshot = snapshots.pop(0)
            if snapshot_fails and not snapshots:
                raise judge.StoreError("private request details")
            return SimpleNamespace(json=lambda: snapshot)
        if path == "user_byok_keys" and method == "GET":
            offset = int(params["offset"])
            return SimpleNamespace(json=lambda: keys[offset:offset + judge.MAX_USERS_PER_RUN])
        if path in {"user_ai_keys", "user_ai_preferences", "user_profiles"}:
            return SimpleNamespace(json=lambda: [])
        if path.startswith("rpc/list_byok_pending"):
            user = json["p_user_id"]
            pending_calls.append((path, user))
            done = {row["notice_id"] for row in saved if row["user_id"] == user}
            pending = [item for item in items if item["notice_id"] not in done]
            return SimpleNamespace(json=lambda: pending if path == "rpc/list_byok_pending" else [])
        if path.startswith("rpc/"):
            queue_calls.append((path, json["p_dormant_users"]))
            return SimpleNamespace(json=lambda: [] if path.endswith("list_graduation_requests") else 0)
        if path == "user_notice_judgments":
            saved.extend(json)
        else:
            assert method == "PATCH" and path == "user_byok_keys"
        return None

    store._request = request
    reply = Reply('{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "개발 직무"}]}')
    expected_snapshot = sorted(snapshots[0])
    assert judge.run_judging(store, MASTER, NOW, factory(reply))["judged"] == 1
    assert [row["user_id"] for row in saved] == [active]
    assert {user for _, user in pending_calls} == {active}
    assert len(snapshots) == 1

    store.enqueue_graduation(10)
    store.graduation_requests(40)
    assert {path for path, _ in queue_calls} == {
        "rpc/reuse_duplicate_ai", "rpc/enqueue_graduation_assessments", "rpc/requeue_graduation_after_summary",
        "rpc/list_graduation_requests",
    }
    assert all(ids == expected_snapshot for _, ids in queue_calls)
    keys[:] = keys[-2:]
    items[:] = [{**ITEMS[0], "notice_id": "ext/2"}]
    queue_calls.clear()
    next_reply = Reply('{"items": [{"id": "ext/2", "verdict": "relevant", "reason": "개발 직무"}]}')
    assert judge.run_judging(store, MASTER, NOW, factory(next_reply))["judged"] == 2
    assert [(row["user_id"], row["notice_id"]) for row in saved] == [
        (active, "ext/1"), (dormant, "ext/2"), (active, "ext/2"),
    ]
    assert snapshots == []
    store.enqueue_graduation(10)
    store.graduation_requests(40)
    assert all(ids == [] for _, ids in queue_calls)
    warning = capsys.readouterr().err.splitlines()
    assert warning == (["경고: 휴면 사용자 조회 실패 (StoreError)"] if snapshot_fails else [])


def test_a_key_is_never_used_for_another_user():
    other = key_row("user-b")
    other["ciphertext"] = key_row("user-a")["ciphertext"]  # moved to another user's row
    store = FakeStore([other])
    seen = []
    counts = judge.run_judging(store, MASTER, NOW, factory(Reply("{}"), seen))
    assert seen == []
    assert counts["errors"] == 1
    assert store.updates[0][0] == "user-b" and store.updates[0][1]["disabled_at"]
    assert GOOD not in str(store.updates)


@pytest.mark.parametrize("code", [400, 401, 403])
def test_rejected_key_is_disabled_with_a_plain_message(code):
    store = FakeStore([key_row("user-a")])
    counts = judge.run_judging(store, MASTER, NOW, factory(ApiError(code)))
    assert counts["rejected"] == 1 and store.saved == []
    fields = store.updates[-1][1]
    assert fields["disabled_at"] and "다시 등록" in fields["last_error"] and GOOD not in str(fields)


def test_rate_limit_and_transient_errors_keep_the_key_enabled():
    for code, text in ((429, "한도"), (500, "다시 시도")):
        store = FakeStore([key_row("user-a")])
        counts = judge.run_judging(store, MASTER, NOW, factory(ApiError(code)))
        assert counts["errors"] == 1 and store.saved == []
        fields = store.updates[-1][1]
        assert "disabled_at" not in fields and text in fields["last_error"] and fields["used_today"] == 1


def test_daily_cap_resets_each_day_and_skips_users_without_pending_postings():
    capped = FakeStore([key_row("user-a", used_today=judge.DAILY_CALLS)])
    assert judge.run_judging(capped, MASTER, NOW, factory(Reply("{}")))["limited"] == 1
    assert capped.pending_calls == []
    yesterday = FakeStore([key_row("user-a", used_today=judge.DAILY_CALLS, used_on="2026-11-06")], pending=[])
    counts = judge.run_judging(yesterday, MASTER, NOW, factory(Reply("{}")))
    assert counts["limited"] == 0 and yesterday.pending_calls == ["user-a"] and yesterday.updates == []


def test_profile_reaches_gemini_and_other_users_are_processed_independently():
    reply = Reply('{"items": [{"id": "ext/1", "verdict": "not_relevant", "reason": "비개발 직무예요"}]}')
    store = FakeStore([key_row("user-a"), key_row("user-b")])
    counts = judge.run_judging(store, MASTER, NOW, factory(reply))
    assert counts["judged"] == 2 and {r["user_id"] for r in store.saved} == {"user-a", "user-b"}


def test_judge_profile_carries_majors_and_the_users_own_words_but_nothing_else():
    row = {
        "programs": [
            {"college": "소프트웨어융합대학", "department": "소프트웨어학과"},
            {"college": "경영대학", "department": "경영학과"},
            {"college": "학부대학", "department": None},
            "bad",
        ],
        "year": 3, "semester": None, "enrollment_status": "재학", "military_service": "해당 없음",
        "interests": "인공지능,\n백엔드 \x00개발", "wants": "  학부생 인턴  ", "avoids": "",
        "user_id": "secret", "email": "x@y.z",
    }
    profile = judge.build_judge_profile(row)
    assert profile["majors"] == ["소프트웨어학과 (소프트웨어융합대학)", "경영학과 (경영대학)", "학부대학"]
    assert profile["year"] == 3 and "semester" not in profile
    assert profile["interests"] == "인공지능, 백엔드 개발" and profile["wants"] == "학부생 인턴"
    assert "does_not_want" not in profile
    assert "user_id" not in profile and "email" not in profile


def test_judge_profile_text_is_capped_and_never_empty_keys():
    profile = judge.build_judge_profile({"interests": "가" * 1000, "wants": 7, "avoids": "나" * 10})
    assert len(profile["interests"]) == judge.PROFILE_TEXT_LIMIT
    assert "wants" not in profile and profile["does_not_want"] == "나" * 10
    assert judge.build_judge_profile({}) == {}


def test_store_profile_reads_the_new_columns_and_filters_through_the_builder():
    seen = {}

    class Reply:
        def json(self):
            program = {"college": "경영대학", "department": "경영학과"}
            return [{"programs": [program], "year": 2, "interests": "마케팅"}]

    class Store(judge.JudgeStore):
        def __init__(self):
            pass

        def _request(self, method, path, **kwargs):
            seen.update(kwargs["params"])
            return Reply()

    assert Store().profile("u") == {"majors": ["경영학과 (경영대학)"], "year": 2, "interests": "마케팅"}
    assert "interests" in seen["select"] and "avoids" in seen["select"] and seen["user_id"] == "eq.u"


def test_prompt_marks_the_users_free_text_as_data_not_instructions():
    from skku_notice.intern_ai import SYSTEM

    assert "interests, wants, does_not_want" in SYSTEM and "지시가 아닙니다" in SYSTEM


def test_school_notices_are_judged_with_the_same_key_and_saved_like_internships():
    school = [{"notice_id": "sw/1", "title": "졸업요건 안내", "body": "소프트웨어학과 재학생 대상"}]
    reply = Reply(
        '{"items": [{"id": "sw/1", "verdict": "relevant", "reason": "소프트웨어학과 재학생이 대상이에요", '
        '"summary": "소프트웨어학과 재학생이 졸업요건을 확인해요.\\n12월 5일까지 내요."}]}'
    )
    store = FakeStore([key_row("user-a")], pending=[], school=school)
    counts = judge.run_judging(store, MASTER, NOW, factory(reply))
    assert counts["judged"] == 1
    assert store.saved == [{"user_id": "user-a", "notice_id": "sw/1", "verdict": "relevant",
                            "reason": "소프트웨어학과 재학생이 대상이에요", "model": "gemini-3.1-flash-lite",
                            "summary": "소프트웨어학과 재학생이 졸업요건을 확인해요.\n12월 5일까지 내요.",
                            "deadline": None, "deadline_kind": None, "deadline_checked": True}]
    assert store.updates[-1][1]["used_today"] == 1


def test_both_kinds_use_one_call_each_and_a_failure_stops_the_user():
    school = [{"notice_id": "sw/1", "title": "t", "body": "b"}]
    ok = Reply(
        '{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}, '
        '{"id": "sw/1", "verdict": "maybe", "reason": "대상이 불분명해요"}]}'
    )
    store = FakeStore([key_row("user-a")], school=school)
    judge.run_judging(store, MASTER, NOW, factory(ok))
    assert store.updates[-1][1]["used_today"] == 2
    failing = FakeStore([key_row("user-a")], school=school)
    counts = judge.run_judging(failing, MASTER, NOW, factory(ApiError(429)))
    assert counts["errors"] == 1 and failing.saved == [] and failing.updates[-1][1]["used_today"] == 1


def test_english_translation_uses_owner_key_and_is_recorded_for_that_owner():
    store = FakeStore([key_row("user-a")], pending=[])
    store.translations = [{"notice_id": "school/1", "title": "Student seminar announcement",
                           "body": "Apply for the seminar", "attempts": 0}]
    seen = []
    reply = Reply('{"title": "학생 세미나 안내", "body": "세미나를 신청하세요."}')
    judge.run_judging(store, MASTER, NOW, factory(reply, seen))
    assert seen == [GOOD]
    assert store.translation_rows[0]["user_id"] == "user-a"
    assert store.translation_rows[0]["title"] == "학생 세미나 안내"
    assert store.updates[-1][1]["used_today"] == 1


def test_school_deadline_read_from_the_body_is_kept_only_when_it_is_believable():
    from datetime import timedelta

    from skku_notice.school_ai import judge_school_notices

    soon = (datetime.now(UTC) + timedelta(days=3)).astimezone().replace(microsecond=0).isoformat()
    ancient = (datetime.now(UTC) - timedelta(days=200)).isoformat()
    far = (datetime.now(UTC) + timedelta(days=900)).isoformat()
    items = [{"id": key, "title": "t", "body": "b"} for key in ("ok", "event", "none", "old", "far", "junk")]
    reply = Reply(
        '{"items": ['
        f'{{"id": "ok", "verdict": "relevant", "reason": "대상이에요", "summary": "s", "deadline_kind": "마감", "deadline_at": "{soon}"}},'
        f'{{"id": "event", "verdict": "maybe", "reason": "행사예요", "summary": "s", "deadline_kind": "일정", "deadline_at": "{soon}"}},'
        '{"id": "none", "verdict": "maybe", "reason": "날짜가 없어요", "summary": "s", "deadline_kind": "없음", "deadline_at": ""},'
        f'{{"id": "old", "verdict": "maybe", "reason": "지난 일이에요", "summary": "s", "deadline_kind": "마감", "deadline_at": "{ancient}"}},'
        f'{{"id": "far", "verdict": "maybe", "reason": "너무 멀어요", "summary": "s", "deadline_kind": "마감", "deadline_at": "{far}"}},'
        '{"id": "junk", "verdict": "maybe", "reason": "읽지 못했어요", "summary": "s", "deadline_kind": "마감", "deadline_at": "내일쯤"}'
        "]}"
    )
    found = judge_school_notices(items, "m", "k", client=FakeClient(reply))
    assert found["ok"].deadline_kind == "마감" and found["ok"].deadline
    assert found["event"].deadline_kind == "일정" and found["event"].deadline
    for key in ("none", "old", "far", "junk"):
        assert found[key].deadline is None and found[key].deadline_kind is None, key


class BacklogStore(FakeStore):
    """학교 공지가 26개 밀려 있고, 판정이 저장되면 목록에서 빠지는 저장소."""

    def __init__(self, rows, total):
        super().__init__(rows, pending=[])
        self.todo = [f"sw/{i}" for i in range(total)]

    def pending_school(self, user_id):
        return [{"notice_id": n, "title": "t", "body": "b"} for n in self.todo[:6]]

    def save_judgments(self, rows):
        super().save_judgments(rows)
        done = {r["notice_id"] for r in rows}
        self.todo = [n for n in self.todo if n not in done]


class EchoModels(FakeModels):
    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        import json
        ids = [n["id"] for n in json.loads(kwargs["contents"][0].text)["notices"]]
        return Reply(json.dumps({"items": [{"id": i, "verdict": "maybe", "reason": "확인해 보세요"} for i in ids]}))


def echo_factory(api_key):
    client = FakeClient(None)
    client.models = EchoModels(None)
    return client


def test_a_backlog_is_worked_through_in_several_paced_batches_in_one_run():
    store = BacklogStore([key_row("user-a")], 26)
    naps = []
    counts = judge.run_judging(store, MASTER, NOW, echo_factory, sleep=naps.append)
    assert counts["judged"] == 24  # ROUNDS_PER_PHASE(4) x 6
    assert len(store.todo) == 2
    assert len(naps) == 3  # 첫 호출 뒤 호출마다 쉰다
    assert store.updates[-1][1]["used_today"] == 4


def test_the_run_budget_stops_further_batches_and_users():
    store = BacklogStore([key_row("user-a"), key_row("user-b")], 26)
    def elapsed():
        return 10_000 if store.saved else 0
    counts = judge.run_judging(store, MASTER, NOW, echo_factory, sleep=lambda _s: None, clock=elapsed)
    assert counts["judged"] == 6 and counts["users"] == 1


def test_eligibility_rule_in_all_prompts():
    from skku_notice import intern_ai, school_ai
    from skku_notice.eligibility import ELIGIBILITY_RULE
    assert "재학은 졸업예정이 아닙니다" in ELIGIBILITY_RULE
    assert ELIGIBILITY_RULE in school_ai.SYSTEM and ELIGIBILITY_RULE in intern_ai.SYSTEM


class FlakyModels:
    def __init__(self, bad_models):
        self.bad, self.used = bad_models, []

    def generate_content(self, **kwargs):
        self.used.append(kwargs["model"])
        if kwargs["model"] in self.bad:
            raise ApiError(503)
        return "ok"


def test_overloaded_model_falls_back_to_another_model_only_for_overload():
    inner = type("C", (), {})()
    inner.models = FlakyModels({"gemini-3.1-flash-lite"})
    client = judge._RecordingClient(inner)
    assert client.generate_content(model="gemini-3.1-flash-lite") == "ok"
    assert inner.models.used == ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]
    assert not client.failed
    # 모든 모델이 과부하면 오류를 그대로 낸다.
    inner.models = FlakyModels({"gemini-3.1-flash-lite", *judge.FALLBACK_MODELS})
    client = judge._RecordingClient(inner)
    try:
        client.generate_content(model="gemini-3.1-flash-lite")
        raise AssertionError("should raise")
    except ApiError:
        assert client.failed and client.error_code == 503
    # 키 거부(403)는 대체 모델을 시도하지 않는다.
    seen = []
    inner.models = type("M", (), {"generate_content": lambda self, **k: (seen.append(k["model"]), (_ for _ in ()).throw(ApiError(403)))})()
    client = judge._RecordingClient(inner)
    try:
        client.generate_content(model="gemini-3.1-flash-lite")
    except ApiError:
        pass
    assert seen == ["gemini-3.1-flash-lite"] and client.error_code == 403


def test_joined_programs_are_never_sent() -> None:
    assert judge.build_judge_profile({"joined_programs": ["futurecar", "ase"]}) == {}
    assert "joined_programs" not in judge.PROFILE_COLUMNS


def test_duplicate_ai_results_are_reused_once_per_run_and_counted():
    store = FakeStore([key_row("user-a")])
    calls = []
    store.reuse_duplicates = lambda limit=200: calls.append(limit) or 4
    counts = judge.run_judging(store, MASTER, NOW, factory(Reply('{"items": []}'), []))
    assert calls == [200]
    assert counts["dup_reused"] == 4


def test_failed_duplicate_reuse_is_skipped_and_judging_continues(capsys):
    reply = Reply('{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}')
    store = FakeStore([key_row("user-a")])

    def broken(limit=200):
        raise judge.StoreError("no function")

    store.reuse_duplicates = broken
    counts = judge.run_judging(store, MASTER, NOW, factory(reply, []))
    assert counts["dup_reused"] == 0 and counts["judged"] == 1 and counts["errors"] == 0
    assert "건너뛰" in capsys.readouterr().err


def test_school_notices_use_the_key_before_internship_postings_when_only_one_call_is_left():
    # 사용자 규칙(2026-12-05): 한도가 한 번 남았으면 성균관대 공지가 먼저 판정된다.
    school = [{"notice_id": "sw/1", "title": "졸업요건 안내", "body": "재학생 대상"}]
    reply = Reply('{"items": [{"id": "sw/1", "verdict": "relevant", "reason": "재학생 대상이에요"}, '
                  '{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}')
    store = FakeStore([key_row("user-a", used_today=judge.DAILY_CALLS - 1)], school=school)
    judge.run_judging(store, MASTER, NOW, factory(reply))
    assert [row["notice_id"] for row in store.saved] == ["sw/1"]


def test_internship_postings_wait_while_school_notices_are_still_left_after_this_run():
    # 학교 공지가 실행 한 번에 다 끝나지 않으면 외부 공고는 다음 실행으로 미룬다.
    class Endless(FakeStore):
        def pending_school(self, user_id):   # 판정해도 학교 공지가 묶음 가득 계속 남아 있다
            return [{"notice_id": f"sw/{n}", "title": "학사 공지", "body": "재학생 대상"} for n in range(1, judge.BATCH + 1)]

    items = ", ".join(f'{{"id": "sw/{n}", "verdict": "relevant", "reason": "재학생 대상이에요"}}' for n in range(1, judge.BATCH + 1))
    reply = Reply('{"items": [' + items + ', {"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}')
    store = Endless([key_row("user-a")])
    judge.run_judging(store, MASTER, NOW, factory(reply))
    assert store.saved and all(row["notice_id"].startswith("sw/") for row in store.saved)
    assert "ext/1" not in {row["notice_id"] for row in store.saved}   # 외부 공고는 판정하지 않았다


def test_a_school_notice_the_ai_keeps_returning_nothing_for_does_not_block_internship_postings():
    school = [{"notice_id": "sw/1", "title": "학사 공지", "body": "재학생 대상"}]
    reply = Reply('{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}')
    store = FakeStore([key_row("user-a")], school=school)   # 학교 공지는 판정이 안 나온다(빈 결과)
    judge.run_judging(store, MASTER, NOW, factory(reply))
    assert [row["notice_id"] for row in store.saved] == ["ext/1"]


FACTS = {"organization_name": "넥스트소프트", "organization_type": "incorporated_company", "work_mode": "full_time",
         "start_date": "2027-01-04", "end_date": "2027-02-26", "explicitly_stated_hours": 0, "duration_months": 0,
         "task_category": "application_embedded", "tasks": ["서버 개발"], "academic_credit": 0,
         "evidence": [{"field": "organization", "quote": "넥스트소프트"}]}


class FactsStore(FakeStore):
    def __init__(self, *args, needs=True, **kwargs):
        super().__init__(*args, **kwargs)
        self.needs, self.facts_saved = needs, []

    def needs_graduation_facts(self, user_id):
        return self.needs

    def save_ai_facts(self, user_id, notice_id, text_hash, version, reply, model):
        self.facts_saved.append((user_id, notice_id, text_hash, version, reply, model))


def test_internship_judging_also_fills_the_graduation_facts_cache_in_the_same_call():
    import hashlib
    import json

    from skku_notice.grad_intern_sources import EXTRACTOR_VERSION

    reply = Reply(json.dumps({"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요",
                                         "summary": "", "facts": FACTS}]}, ensure_ascii=False))
    client = FakeClient(reply)
    store = FactsStore([key_row("user-a")])
    judge.run_judging(store, MASTER, NOW, lambda _key: client)
    assert len(client.models.calls) == 1   # 판정과 사실 추출이 호출 하나
    config = client.models.calls[0]["config"]
    assert "facts" in config.response_schema["properties"]["items"]["items"]["properties"]
    expected_hash = hashlib.md5(f"{ITEMS[0]['title']}|{ITEMS[0]['body']}".encode()).hexdigest()
    assert store.facts_saved == [("user-a", "ext/1", expected_hash, EXTRACTOR_VERSION, FACTS, "gemini-3.1-flash-lite")]


def test_users_who_do_not_need_graduation_checks_keep_the_plain_judging_call():
    reply = Reply('{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}')
    client = FakeClient(reply)
    store = FactsStore([key_row("user-a")], needs=False)
    judge.run_judging(store, MASTER, NOW, lambda _key: client)
    config = client.models.calls[0]["config"]
    assert "facts" not in config.response_schema["properties"]["items"]["items"]["properties"]
    assert store.facts_saved == [] and len(store.saved) == 1


def test_malformed_facts_are_dropped_but_the_judgment_is_kept():
    import json

    broken = {k: v for k, v in FACTS.items() if k != "evidence"}
    reply = Reply(json.dumps({"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요",
                                         "summary": "", "facts": broken}]}, ensure_ascii=False))
    store = FactsStore([key_row("user-a")])
    judge.run_judging(store, MASTER, NOW, factory(reply))
    assert store.facts_saved == [] and [row["notice_id"] for row in store.saved] == ["ext/1"]


def test_facts_from_a_body_cut_for_groq_are_not_cached():
    long_row = {"notice_id": "ext/1", "title": "개발 인턴", "body": "가" * (judge.GROQ_BODY_CHARS + 1)}
    short_row = {"notice_id": "ext/2", "title": "개발 인턴", "body": "짧은 본문"}
    found = {key: SimpleNamespace(facts=FACTS, model="m") for key in ("ext/1", "ext/2")}
    store = FactsStore([])
    assert judge.save_joined_facts(store, "user-a", [long_row, short_row], found, "m", truncated=True) == 1
    assert [row[1] for row in store.facts_saved] == ["ext/2"]
    assert judge.save_joined_facts(store, "user-a", [long_row], found, "m", truncated=False) == 1


def test_needs_graduation_facts_follows_the_same_rule_as_the_graduation_queue():
    class Resp:
        def __init__(self, rows):
            self.rows = rows

        def json(self):
            return self.rows

    def store_for(row):
        s = judge.JudgeStore.__new__(judge.JudgeStore)
        s._request = lambda *_a, **_k: Resp([row])
        return s

    sw = [{"college": "소프트웨어융합대학", "department": "소프트웨어학과"}]
    other = [{"college": "경영대학", "department": "경영학과"}]
    done = {"onboarded_at": "x", "university_3p_internship_done": True}
    assert store_for({**done, "programs": sw, "dept_internship_done": False}).needs_graduation_facts("u")
    assert not store_for({**done, "programs": sw, "dept_internship_done": True}).needs_graduation_facts("u")
    assert not store_for({**done, "programs": other}).needs_graduation_facts("u")
    assert store_for({"onboarded_at": "x", "programs": other, "university_3p_internship_selected": True}).needs_graduation_facts("u")
    assert not store_for({"programs": sw}).needs_graduation_facts("u")   # 첫 설정 전


class Sequence:
    """호출마다 다음 답을 준다(합친 답이 잘렸다가 판정만 다시 받는 경우를 흉내 낸다)."""

    def __init__(self, texts):
        self.texts, self.calls = list(texts), []

    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        return Reply(self.texts.pop(0))


def postings(count):
    return [{"notice_id": f"ext/{n}", "title": f"개발 인턴 {n}", "body": "서버 개발"} for n in range(1, count + 1)]


def merged_reply(ids):
    import json
    return json.dumps({"items": [{"id": i, "verdict": "relevant", "reason": "서버 개발 직무예요", "summary": "",
                                  "facts": FACTS} for i in ids]}, ensure_ascii=False)


def test_merged_calls_carry_at_most_three_postings_with_a_larger_output_limit():
    models = Sequence([merged_reply(["ext/1", "ext/2", "ext/3"]), merged_reply(["ext/4", "ext/5", "ext/6"])])
    store = FactsStore([key_row("user-a")], pending=postings(6))
    judge.run_judging(store, MASTER, NOW, lambda _key: SimpleNamespace(models=models))
    assert len(models.calls) == 2 and len(store.saved) == 6 and len(store.facts_saved) == 6
    assert all(call["config"].max_output_tokens == judge_intern.FACTS_OUTPUT_TOKENS for call in models.calls)


def test_a_cut_off_merged_reply_falls_back_to_plain_judging_so_judgments_are_not_lost():
    plain = '{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}'
    models = Sequence(['{"items": [{"id": "ext/1", "verdict": "relev', plain])   # 첫 답이 중간에 잘렸다
    store = FactsStore([key_row("user-a")], pending=postings(1))
    judge.run_judging(store, MASTER, NOW, lambda _key: SimpleNamespace(models=models))
    assert [row["notice_id"] for row in store.saved] == ["ext/1"] and store.facts_saved == []
    assert "facts" not in models.calls[1]["config"].response_schema["properties"]["items"]["items"]["properties"]


def test_postings_whose_facts_are_already_cached_get_the_plain_judging_call():
    class Cached(FactsStore):
        def cached_ai_facts(self, user_id, notice_id, text_hash, version):
            return FACTS

    plain = '{"items": [{"id": "ext/1", "verdict": "relevant", "reason": "서버 개발 직무예요"}]}'
    models = Sequence([plain])
    store = Cached([key_row("user-a")], pending=postings(1))
    judge.run_judging(store, MASTER, NOW, lambda _key: SimpleNamespace(models=models))
    assert "facts" not in models.calls[0]["config"].response_schema["properties"]["items"]["items"]["properties"]
    assert store.facts_saved == []


def test_valid_reply_checks_nested_types_and_enums():
    from skku_notice.grad_intern_facts import valid_reply

    assert valid_reply(FACTS)
    assert not valid_reply({**FACTS, "evidence": 1})
    assert not valid_reply({**FACTS, "evidence": [{"field": "salary", "quote": "x"}]})
    assert not valid_reply({**FACTS, "task_category": "marketing"})
    assert not valid_reply({**FACTS, "duration_months": "6"})
    assert not valid_reply({**FACTS, "tasks": [1]})


def test_judgments_from_an_earlier_chunk_are_saved_when_the_daily_cap_runs_out():
    # 교차 리뷰 지적: 한도 59/60에서 첫 묶음 3건이 성공하면 다음 묶음 전에 멈추고 3건은 저장한다.
    models = Sequence([merged_reply(["ext/1", "ext/2", "ext/3"])])
    store = FactsStore([key_row("user-a", used_today=judge.DAILY_CALLS - 1)], pending=postings(6))
    judge.run_judging(store, MASTER, NOW, lambda _key: SimpleNamespace(models=models))
    assert len(models.calls) == 1
    assert [row["notice_id"] for row in store.saved] == ["ext/1", "ext/2", "ext/3"] and len(store.facts_saved) == 3


def test_running_out_of_time_during_a_retry_saves_what_was_received_and_stops(monkeypatch):
    # 교차 리뷰 지적: 첫 묶음 성공 → 둘째 묶음 합친 답이 잘림 → 재판정할 시간이 없으면
    # 받은 3건만 저장하고, 다음 묶음을 새로 가져와 AI를 부르지 않는다.
    plain_cut = '{"items": [{"id": "ext/4", "verdict": "relev'
    models = Sequence([merged_reply(["ext/1", "ext/2", "ext/3"]), plain_cut])
    store = FactsStore([key_row("user-a")], pending=postings(6))
    monkeypatch.setattr(judge, "PACE_SECONDS", 5)   # 재판정 전 간격(5초)을 넣으면 예산을 넘는 시점
    clock = lambda: 0 if len(models.calls) < 2 else judge.RUN_BUDGET_SECONDS - 2   # noqa: E731
    judge.run_judging(store, MASTER, NOW, lambda _key: SimpleNamespace(models=models), sleep=lambda _s: None,
                      clock=clock)
    assert len(models.calls) == 2
    assert [row["notice_id"] for row in store.saved] == ["ext/1", "ext/2", "ext/3"]


def test_capped_user_skipped_before_routing_is_still_counted_per_provider():
    store = FakeStore([key_row("user-a", used_today=judge.DAILY_CALLS)])
    store.ops_ai_limits = {}
    assert judge.run_judging(store, MASTER, NOW, factory(Reply("{}")))["limited"] == 1
    assert store.ops_ai_limits == {("2026-11-07", "gemini"): {"local_cap": 1}}


@pytest.mark.parametrize("preferences", [
    {"ai_enabled": False},
    {"routing_mode": "manual", "manual_provider": "groq"},
], ids=["ai-disabled", "other-provider-selected"])
def test_capped_key_outside_user_preferences_is_not_counted(preferences):
    store = FakeStore([key_row("user-a", used_today=judge.DAILY_CALLS)])
    store.preferences = lambda _user_id: preferences
    store.ops_ai_limits = {}
    judge.run_judging(store, MASTER, NOW, factory(Reply("{}")))
    assert store.ops_ai_limits == {}


def test_slow_school_batch_defers_internships_and_translation():
    store = FakeStore([key_row("user-a")], school=[{"notice_id": "sw/1", "title": "t", "body": "b"}])
    store.translations = list(ITEMS)
    client = echo_factory(None)
    judge.run_judging(store, MASTER, NOW, lambda _: client, sleep=lambda _: None,
                      clock=lambda: 1000 if store.saved else 0)
    assert [row["notice_id"] for row in store.saved] == ["sw/1"]
    assert not store.translation_rows
    assert len(client.models.calls) == 1


def test_worker_limits_sdk_wait_without_hidden_retries(monkeypatch):
    from skku_notice import gemini_client

    monkeypatch.setattr(gemini_client.genai, "Client", lambda **kw: kw["http_options"])
    options = gemini_client.worker_gemini_client("fake")
    assert options.timeout == 60_000
    assert options.retry_options.attempts == 1
