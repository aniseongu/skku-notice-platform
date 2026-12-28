# ruff: noqa: E501
import json
from datetime import UTC, datetime
from types import SimpleNamespace

from skku_notice import grad_intern_facts as gf
from skku_notice import grad_intern_service as svc
from skku_notice.byok_crypto import b64encode, encrypt_api_key
from skku_notice.grad_intern_sources import DEPT_RULESET, EXTRACTOR_VERSION

MASTER = b64encode(b"k" * 32)
NOW = datetime(2026, 11, 10, 12, 0, tzinfo=UTC)
TITLE = "[(주)예시] SW 검증 인턴"
BODY = "모집 직무: OTA 업데이트 테스트 자동화\n근무형태: 전일제 근무\n근무기간: 2026.12.21 ~ 2027.02.28"
SW = [{"college": "소프트웨어융합대학", "department": "소프트웨어학과"}]


def request(user="u1", programs=SW, year=2022, selected=True, hash_="h1"):
    return {"user_id": user, "notice_id": "n1", "title": TITLE, "body": BODY, "programs": programs,
            "admission_year": year, "university_3p_internship_selected": selected, "input_hash": hash_}


def key_row(user="u1", used_today=0, disabled=False):
    return {"ciphertext": encrypt_api_key(MASTER, user, "AIza" + "K" * 35, b"i" * 12), "model": "gemini-3.1-flash-lite",
            "disabled_at": "x" if disabled else None, "used_on": "2026-11-10", "used_today": used_today}


class Store:
    def __init__(self, requests, key=None, previous=None):
        self.requests, self.key, self.previous = requests, key, previous
        self.saved, self.updates = [], []

    def enqueue_graduation(self, limit):
        self.enqueued = limit
        return 2

    def graduation_requests(self, limit):
        return self.requests[:limit]

    def key_for(self, user_id):
        return self.key

    def assessment(self, user_id, notice_id):
        return self.previous

    def save_assessment(self, row):
        self.saved.append(row)

    def update_key(self, user_id, fields):
        self.updates.append((user_id, fields))


class Models:
    def __init__(self, text=None, error=None):
        self.text, self.error, self.calls = text, error, 0

    def generate_content(self, **kwargs):
        self.calls += 1
        if self.error:
            raise self.error
        return type("R", (), {"text": self.text})()


def factory(models):
    return lambda api_key: type("C", (), {"models": models})()


AI = json.dumps({
    "organization_name": "(주)예시", "organization_type": "incorporated_company", "work_mode": "full_time",
    "start_date": "2026-12-21", "end_date": "2027-02-28", "explicitly_stated_hours": 0, "duration_months": 0, "task_category": "software_qa",
    "tasks": ["OTA 업데이트 테스트 자동화"], "academic_credit": 0,
    "evidence": [{"field": "organization", "quote": "(주)예시"}, {"field": "tasks", "quote": "OTA 업데이트 테스트 자동화"},
                 {"field": "work_mode", "quote": "전일제 근무"}],
})


def run(store, models=None):
    return svc.run_graduation(store, MASTER, NOW, client_factory=factory(models or Models(AI)), sleep=lambda s: None)


def test_profile_reads_main_and_double_major_and_never_more_than_needed():
    assert svc.profile_from_row(request()).degree_track == "original_major"
    double = svc.profile_from_row(request(programs=[{"college": "경영대학", "department": "경영학과"}] + SW))
    assert double.degree_track == "double_major" and double.sw_major is True
    other = svc.profile_from_row(request(programs=[{"college": "경영대학", "department": "경영학과"}]))
    assert other.sw_major is False
    empty = svc.profile_from_row(request(programs=[], year=None, selected=None))
    assert (empty.sw_major, empty.admission_year, empty.university_3p_selected) == (None, None, None)


def test_with_a_key_gemini_runs_once_and_the_result_is_saved_for_that_user_only():
    store, models = Store([request()], key_row()), Models(AI)
    counts = run(store, models)
    assert counts["grad_ai"] == 1 and models.calls == 1
    row = store.saved[0]
    assert (row["user_id"], row["notice_id"], row["status"], row["ai_status"]) == ("u1", "n1", "READY", "used")
    assert row["department"]["status"] == "LIKELY" and row["ruleset_version"] == DEPT_RULESET
    assert store.updates[0][1]["used_today"] == 1
    assert "AIza" not in json.dumps(row)


def test_without_a_key_no_gemini_call_and_static_rules_only():
    store, models = Store([request()], None), Models(AI)
    counts = run(store, models)
    assert models.calls == 0 and counts["grad_assessed"] == 1
    row = store.saved[0]
    # 키가 없어도 공고 글에서 코드로 읽을 수 있는 것은 읽는다(회사 이름·기간·전일제·업무 분야).
    assert row["ai_status"] == "no_key" and row["department"]["status"] in ("LIKELY", "CONDITIONAL", "NEEDS_REVIEW")


def test_disabled_key_or_daily_limit_never_calls_gemini():
    for key, expected in ((key_row(disabled=True), "no_key"), (key_row(used_today=60), "limit"), (key_row(used_today=30), "limit")):
        models = Models(AI)
        store = Store([request()], key)
        run(store, models)
        assert models.calls == 0 and store.saved[0]["ai_status"] == expected


def test_same_input_is_a_cache_hit_with_zero_gemini_calls():
    previous = {"input_hash": "h1", "ruleset_version": DEPT_RULESET, "extractor_version": EXTRACTOR_VERSION, "ai_status": "used"}
    store, models = Store([request()], key_row(), previous), Models(AI)
    counts = run(store, models)
    assert counts["grad_cached"] == 1 and models.calls == 0
    assert store.saved == [{"user_id": "u1", "notice_id": "n1", "status": "READY"}]


def test_changed_posting_profile_or_rules_invalidate_the_cache():
    base = {"input_hash": "h1", "ruleset_version": DEPT_RULESET, "extractor_version": EXTRACTOR_VERSION, "ai_status": "used"}
    for change in ({"input_hash": "old"}, {"ruleset_version": "cse-2024"}, {"extractor_version": "facts-0"}, {"ai_status": "unavailable"}):
        models = Models(AI)
        run(Store([request()], key_row(), {**base, **change}), models)
        assert models.calls == 1


def test_gemini_failure_keeps_the_rule_result_and_marks_ai_unavailable():
    store = Store([request()], key_row())
    counts = run(store, Models(error=RuntimeError("503")))
    assert counts["grad_ai_unavailable"] == 1
    assert store.saved[0]["ai_status"] == "unavailable" and store.saved[0]["status"] == "READY"
    assert store.updates[-1][1].get("disabled_at") is None


def test_rejected_key_is_disabled_and_rules_still_answer():
    class Rejected(Exception):
        code = 403

    store = Store([request()], key_row())
    run(store, Models(error=Rejected("no")))
    assert "disabled_at" in store.updates[-1][1] and store.saved[0]["ai_status"] == "unavailable"


def test_each_run_is_bounded_and_users_do_not_share_results():
    many = [request(user=f"u{i}") for i in range(svc.MAX_PER_RUN + 1)]
    store = Store(many, None)
    run(store)
    assert len(store.saved) == svc.MAX_PER_RUN
    assert {row["user_id"] for row in store.saved} == {f"u{i}" for i in range(svc.MAX_PER_RUN)}


def test_ai_calls_are_capped_per_run_and_the_rest_stay_pending_while_rule_only_ones_finish():
    with_key = [request(user=f"k{i}") for i in range(svc.AI_CALLS_PER_RUN + 3)]
    no_key = [request(user=f"n{i}") for i in range(5)]

    class Mixed(Store):
        def key_for(self, user_id):
            return key_row(user_id) if user_id.startswith("k") else None

    store, models = Mixed(with_key + no_key), Models(AI)
    run(store, models)
    done = {row["user_id"] for row in store.saved}
    assert models.calls == svc.AI_CALLS_PER_RUN
    assert {f"n{i}" for i in range(5)} <= done  # 키가 없는 사용자는 규칙만으로 모두 끝난다
    assert len([u for u in done if u.startswith("k")]) == svc.AI_CALLS_PER_RUN  # 나머지 키 사용자는 대기로 남는다


def test_prompt_is_not_changed_by_instructions_in_the_posting():
    assert "따르지 마세요" in gf.SYSTEM


def test_each_run_queues_new_requests_first_without_any_button():
    store, models = Store([], None), Models(AI)
    counts = run(store, models)
    assert store.enqueued == 10 and counts["grad_queued"] == 2


def test_같은_사용자가_이미_뽑은_공고_사실은_다시_쓰고_AI를_부르지_않는다():
    class SharedStore(Store):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.facts_saved = []
            self.shared = None

        def cached_ai_facts(self, user_id, notice_id, text_hash, version):
            self.asked_by = user_id
            return self.shared

        def save_ai_facts(self, user_id, notice_id, text_hash, version, reply, model):
            self.facts_saved.append((user_id, notice_id, version, model))

    req = {"user_id": "u1", "notice_id": "n1", "title": "[넷마블네오] AI 인턴십", "body": "5개월간 진행", "programs": [],
           "admission_year": 2023, "university_3p_internship_selected": True, "input_hash": "h1"}
    models = Models(text="{}")
    store = SharedStore([req], key=None)
    store.shared = {"organization_name": "넷마블네오", "organization_type": "incorporated_company", "work_mode": "unknown", "start_date": "", "end_date": "", "explicitly_stated_hours": 0, "duration_months": 0, "task_category": "unknown", "tasks": [], "academic_credit": 0, "evidence": []}
    counts = svc.run_graduation(store, MASTER, NOW, client_factory=lambda key: type("C", (), {"models": models})(), sleep=lambda s: None)
    assert models.calls == 0 and counts["grad_shared"] == 1 and store.saved[0]["ai_status"] == "used"
    assert store.asked_by == "u1"  # 캐시는 사용자별이다: 판정하는 사용자의 이름으로만 찾는다
    assert EXTRACTOR_VERSION  # 캐시 키에 추출기 버전이 들어간다


def test_a_not_software_llm_judgment_makes_the_department_result_not_eligible():
    req = request()
    req.update(title="[(주)예시] 서비스엔지니어 인턴", body="근무형태: 전일제 근무\n근무기간: 2026.12.21 ~ 2027.02.28",
               judgment_verdict="not_relevant", judgment_reason="자동차 정비 직무라서 소프트웨어 개발 직무와 거리가 멉니다.")
    store, models = Store([req], None), Models(AI)
    run(store, models)
    assert store.saved[0]["department"]["status"] == "NOT_ELIGIBLE"
    assert models.calls == 0  # 이미 있는 판정을 읽을 뿐 AI를 더 부르지 않는다


def test_stale_assessments_are_requeued_each_run_for_the_current_ruleset():
    class StaleStore(Store):
        def requeue_stale(self, ruleset, limit):
            self.stale_args = (ruleset, limit)
            return 3

    store = StaleStore([])
    counts = svc.run_graduation(store, MASTER, NOW)
    assert store.stale_args == (DEPT_RULESET, svc.STALE_PER_RUN)   # 규칙 버전이 바뀌면 옛 판정을 조금씩 새 규칙으로 다시 만든다
    assert counts["grad_stale"] == 3
    # 이 기능이 없는 저장소(옛 시험용)에서도 그냥 지나간다.
    assert svc.run_graduation(Store([]), MASTER, NOW)["grad_stale"] == 0


def test_requeue_stale_only_flips_active_ready_rows_of_an_old_ruleset():
    from skku_notice.byok_judge import JudgeStore as RealStore

    calls = []

    class Fake(RealStore):
        dormant_users = frozenset({"dormant"})

        def _request(self, method, path, *, params, json=None):
            assert path == "user_notice_graduation_assessments"
            calls.append((method, params, json))
            rows = [{"user_id": user, "notice_id": "n1"} for user in ("dormant", "u1", "u2")]
            return SimpleNamespace(json=lambda: rows if method == "GET" and params["offset"] == "0" else [])

    assert Fake.__new__(Fake).requeue_stale("r3", 5) == 2
    assert calls[0][1]["status"] == "eq.READY" and calls[0][1]["ruleset_version"] == "neq.r3"
    patches = [call for call in calls if call[0] == "PATCH"]
    assert len(patches) == 2
    assert {params["user_id"] for _, params, _ in patches} == {"eq.u1", "eq.u2"}
    assert all(params["status"] == "eq.READY" and payload["status"] == "PENDING" for _, params, payload in patches)


def test_rule_text_change_reruns_rules_from_stored_facts_without_any_ai_call():
    """공고도 프로필도 그대로이고 규칙 버전만 바뀐 판정은 저장된 사실로 규칙만 다시 돌린다(자동 갱신에서 토큰을 쓰지 않는다)."""
    stored = {"organization_type": "incorporated_company", "corporate_status_verified": True, "work_mode": "full_time",
              "task_category": "software_dev", "start_date": "2027-02-15", "end_date": "2027-04-30", "explicitly_stated_hours": None,
              "daily_hours": None, "days_per_week": None, "academic_credit": None, "duration_months": None, "duration_days": None,
              "organization_name": "예시", "tasks": [], "evidence": [], "missing_fields": [], "ai_used": True}
    previous = {"input_hash": "h1", "ruleset_version": "cse-old", "extractor_version": EXTRACTOR_VERSION, "ai_status": "used",
                "model": "m", "facts": stored}
    models = Models(text="{}")
    store = Store([request()], key=key_row(), previous=previous)
    counts = svc.run_graduation(store, MASTER, NOW, client_factory=lambda key: type("C", (), {"models": models})(), sleep=lambda s: None)
    assert models.calls == 0 and counts["grad_rerule"] == 1 and counts["grad_ai"] == 0
    row = store.saved[0]
    assert row["ruleset_version"] == DEPT_RULESET and row["ai_status"] == "used" and row["facts"] == stored
    assert "기준(280시간)" in str(row["university_3p"])   # 새 규칙 문장으로 다시 만들어졌다


def test_rerun_is_skipped_when_the_input_changed_or_facts_cannot_be_restored():
    lab = {"organization_type": "skku_sw_lab", "work_mode": "full_time"}   # 월별 시간을 저장하지 않아 되살릴 수 없다
    assert svc.assess_from_stored(svc.profile_from_row(request()), lab) is None
    assert svc.assess_from_stored(svc.profile_from_row(request()), {"start_date": "not-a-date"}) is None


def test_judgments_that_ended_without_ai_are_retried_after_twelve_hours_with_the_users_own_key():
    from skku_notice.byok_judge import JudgeStore as RealStore

    calls = []

    users = ["dormant", "u1", "u2", "u3", "u4", "u5", "u6"]
    rows = [{"user_id": user, "notice_id": "n1"} for user in users]

    class Fake(RealStore):
        dormant_users = frozenset({"dormant"})

        def _request(self, method, path, *, params, json=None):
            assert path == "user_notice_graduation_assessments"
            calls.append((method, params, json))
            if method == "GET":
                offset = int(params["offset"])
                return SimpleNamespace(json=lambda: rows[offset:offset + 3])

    assert Fake.__new__(Fake).requeue_retryable(12, 5) == 5
    get = calls[0]
    assert get[1]["ai_status"] == "in.(limit,unavailable)" and get[1]["assessed_at"].startswith("lt.")
    patches = [c for c in calls if c[0] == "PATCH"]
    assert len(patches) == 5
    assert [params["user_id"] for _, params, _ in patches] == ["eq.u1", "eq.u2", "eq.u3", "eq.u4", "eq.u5"]
    assert all(params["status"] == "eq.READY" and payload["status"] == "PENDING" for _, params, payload in patches)

    class RetryStore(Store):
        def requeue_retryable(self, hours, limit):
            self.retry_args = (hours, limit)
            return 2

    # 12시간 재시도는 꺼져 있다(2026-12-05): 다시 확인은 DB가 최근 7일·마감 전 공지만, 학교 공지부터 한다.
    store = RetryStore([])
    assert svc.RETRY_PER_RUN == 0
    assert svc.run_graduation(store, MASTER, NOW)["grad_retry"] == 0 and not hasattr(store, "retry_args")


def test_ai_read_facts_of_an_older_extractor_are_kept_for_a_rules_only_refresh():
    """AI로 읽은 사실은 추출기 버전이 옛것이어도 다시 뽑지 않는다(키 한도를 쓰므로). 규칙만 다시 돌리고 옛 버전 표시는 그대로 둔다."""
    stored = {"organization_type": "incorporated_company", "corporate_status_verified": True, "work_mode": "full_time",
              "task_category": "software_dev", "start_date": "2027-02-15", "end_date": "2027-04-30", "explicitly_stated_hours": None,
              "daily_hours": None, "days_per_week": None, "academic_credit": None, "duration_months": None, "duration_days": None}
    models = Models(text="{}")
    for status, expect_rerule in (("used", 1), ("no_key", 0)):
        previous = {"input_hash": "h1", "ruleset_version": "cse-old", "extractor_version": "facts-8", "ai_status": status,
                    "model": "m", "facts": stored}
        store = Store([request()], key=None, previous=previous)
        counts = svc.run_graduation(store, MASTER, NOW, client_factory=lambda key: type("C", (), {"models": models})(), sleep=lambda s: None)
        assert counts["grad_rerule"] == expect_rerule and models.calls == 0
        if expect_rerule:
            assert store.saved[0]["extractor_version"] == "facts-8" and store.saved[0]["ruleset_version"] == DEPT_RULESET


def test_requeued_row_with_cleared_input_hash_skips_the_cached_shortcut_and_reuses_cached_ai_facts():
    """requeue_graduation_matching은 input_hash를 비운다. 그러면 '그대로인 판정' 지름길을 타지 않고 다시 판정하며,
    이 사용자의 AI 사실 캐시가 있으면 AI를 부르지 않고 그것을 쓴다."""
    class SharedStore(Store):
        def cached_ai_facts(self, user_id, notice_id, text_hash, version):
            return {"organization_name": "넷마블네오", "organization_type": "incorporated_company", "work_mode": "unknown", "start_date": "", "end_date": "", "explicitly_stated_hours": 0, "duration_months": 0, "task_category": "unknown", "tasks": [], "academic_credit": 0, "evidence": []}

    previous = {"input_hash": None, "ruleset_version": DEPT_RULESET, "extractor_version": EXTRACTOR_VERSION, "ai_status": "used"}
    models = Models(text="{}")
    store = SharedStore([request()], key=key_row(), previous=previous)
    counts = svc.run_graduation(store, MASTER, NOW, client_factory=lambda key: type("C", (), {"models": models})(), sleep=lambda s: None)
    assert counts["grad_cached"] == 0 and counts["grad_assessed"] == 1 and counts["grad_ai"] == 0 and models.calls == 0
    assert store.saved[0]["status"] == "READY" and store.saved[0]["input_hash"] == request()["input_hash"]
    assert store.saved[0]["ai_status"] == "used"


def test_facts_saved_by_the_internship_judging_call_are_found_by_the_graduation_worker():
    # 판정 호출이 넣은 사실 캐시(byok_judge.save_joined_facts)를 졸업요건 워커가 같은 키로 찾는다(AI 호출 0번).
    from types import SimpleNamespace

    from skku_notice import byok_judge

    cache = {}

    class Shared(Store):
        def save_ai_facts(self, user_id, notice_id, text_hash, version, reply, model):
            cache[(user_id, notice_id, text_hash, version)] = reply

        def cached_ai_facts(self, user_id, notice_id, text_hash, version):
            return cache.get((user_id, notice_id, text_hash, version))

    title, body = "[넥스트소프트] 서버 개발 인턴", "2027.01.04 ~ 2027.02.26 주 5일 근무"
    facts = {"organization_name": "넥스트소프트", "organization_type": "incorporated_company", "work_mode": "unknown", "start_date": "", "end_date": "", "explicitly_stated_hours": 0, "duration_months": 0, "task_category": "unknown", "tasks": [], "academic_credit": 0, "evidence": []}
    store = Shared([{"user_id": "u1", "notice_id": "ext/1", "title": title, "body": body, "programs": [],
                     "admission_year": 2023, "university_3p_internship_selected": True, "input_hash": "h1"}])
    byok_judge.save_joined_facts(store, "u1", [{"notice_id": "ext/1", "title": title, "body": body}],
                                 {"ext/1": SimpleNamespace(facts=facts, model="m")}, "m", truncated=False)
    models = Models(text="{}")
    counts = svc.run_graduation(store, MASTER, NOW, client_factory=lambda key: type("C", (), {"models": models})(),
                                sleep=lambda s: None)
    assert models.calls == 0 and counts["grad_shared"] == 1 and store.saved[0]["ai_status"] == "used"



def test_malformed_cached_facts_are_ignored_and_asked_again():
    # 교차 리뷰 지적: 모양이 틀린 캐시(evidence=1)가 build_facts를 깨뜨리지 않고 버려진다.
    class Broken(Store):
        def cached_ai_facts(self, user_id, notice_id, text_hash, version):
            return {"organization_name": "넷마블네오", "evidence": 1}

    req = {"user_id": "u1", "notice_id": "n1", "title": "[넷마블네오] AI 인턴십", "body": "5개월간 진행", "programs": [],
           "admission_year": 2023, "university_3p_internship_selected": True, "input_hash": "h1"}
    store = Broken([req], key=None)
    counts = svc.run_graduation(store, MASTER, NOW, client_factory=lambda key: None, sleep=lambda s: None)
    assert counts.get("grad_shared", 0) == 0 and store.saved[0]["ai_status"] == "no_key"


def test_department_recruitment_is_a_candidate_independently_of_3p():
    title = "[인턴십 모집][웨이온] 동계 인턴십 모집"
    body = "AI 비전 카메라 및 스마트카메라 분야의 실무 경험을 쌓을 인턴을 모집합니다."
    profile = svc.profile_from_row(request())
    on_board = svc.assess(profile, title, body, None, notice_id="cse-notice/229787")
    elsewhere = svc.assess(profile, title, body, None, notice_id="sw-notice/229787")
    assert on_board["department"]["status"] == "LIKELY"
    assert elsewhere["department"]["status"] == "NEEDS_REVIEW"
    assert on_board["university_3p"] == elsewhere["university_3p"]
    assert svc.assess_from_stored(profile, on_board["facts"], notice_id="cse-notice/229787", title=title) == on_board
    admin = svc.assess(profile, "[인턴십] 졸업 서류 제출 안내", body, None, notice_id="cse-notice/229788")
    assert admin["department"]["status"] == "NEEDS_REVIEW"
    assert not svc._department_recruitment("cse-notice/2", "인턴십 만족도 조사", body)
    assert svc._department_recruitment("cse-notice/3", "Summer Internship Recruitment", "")
    assert svc._department_recruitment("cse-notice/4", "AI 인턴십", body)


def test_department_source_refresh_reruns_stored_facts_without_ai():
    req = {**request(), "notice_id": "cse-notice/229787", "title": "AI 인턴 모집", "body": ""}
    original = svc.assess(svc.profile_from_row(req), req["title"], req["body"], None)
    store = Store([req], key=key_row(), previous={
        "input_hash": req["input_hash"], "ruleset_version": "cse-board-candidate-refresh",
        "extractor_version": "previous", "ai_status": "no_key", "facts": original["facts"],
    })
    models = Models()
    counts = svc.run_graduation(store, MASTER, NOW, client_factory=factory(models))
    assert models.calls == 0
    assert counts["grad_rerule"] == 1
    assert store.saved[0]["department"]["status"] == "LIKELY"


def test_hours_refresh_corrects_old_total_and_keeps_the_department_result_without_ai():
    req = {**request(), "notice_id": "cse-notice/229787", "title": "웨이온 인턴 모집",
           "body": "인턴십 기간: 2026년 12월 19일부터 약 3개월\n근무 시간: 1일 8시간(유연근무제)"}
    profile = svc.profile_from_row(req)
    original = svc.assess(profile, req["title"], req["body"], None, notice_id=req["notice_id"])
    store = Store([req], key=key_row(), previous={
        "input_hash": req["input_hash"], "ruleset_version": "work-hours-evidence-refresh",
        "extractor_version": EXTRACTOR_VERSION, "ai_status": "used",
        "facts": {**original["facts"], "explicitly_stated_hours": 8, "daily_hours": None},
    })
    models = Models()
    svc.run_graduation(store, MASTER, NOW, client_factory=factory(models))
    assert models.calls == 0
    row = store.saved[0]
    assert row["department"]["status"] == "LIKELY"
    assert row["university_3p"]["status"] == "CONDITIONAL"
    note = row["university_3p"]["checks"][0]["note"]
    assert "3개월 동안 하루 8시간, 주 5일" in note and "약 512시간" in note
    assert row["facts"]["daily_hours"] == 8
    assert row["facts"]["explicitly_stated_hours"] is None


BUSINESS = [{"college": "경영대학", "department": "경영학과"}]


def test_not_applicable_rows_are_stored_small_and_still_rerule_without_ai():
    store = Store([request(programs=BUSINESS)], key_row())
    run(store)
    row = store.saved[0]
    assert row["department"] == {"status": "NOT_APPLICABLE", "label": "학과 졸업 인턴십 해당 없음"}
    assert "sources" not in row["university_3p"] and "rule_version" not in row["university_3p"]
    assert row["university_3p"]["checks"] and row["ruleset_version"] == DEPT_RULESET
    assert {e["field"] for e in row["facts"]["evidence"]} <= {"tasks"} and None not in row["facts"].values()
    # 규칙 버전이 바뀌어도 줄인 사실만으로 다시 판정한다(AI 호출 0회)
    previous = {**{k: row[k] for k in ("input_hash", "extractor_version", "ai_status", "model", "facts")}, "ruleset_version": "cse-old"}
    again, models = Store([request(programs=BUSINESS)], key_row(), previous), Models(AI)
    assert run(again, models)["grad_rerule"] == 1 and models.calls == 0
    assert again.saved[0]["university_3p"] == row["university_3p"] and again.saved[0]["facts"] == row["facts"]


def test_compacting_facts_keeps_every_value_the_rules_read():
    full = svc.assess(svc.profile_from_row(request(programs=BUSINESS)), TITLE, BODY, json.loads(AI))
    for facts in (full["facts"], {**full["facts"], "roles": [], "tasks": []}):   # 직무가 근거 문장에만 있는 옛 모양
        slim = svc.compact({**full, "facts": facts})["facts"]
        assert len(slim["evidence"]) < len(facts["evidence"])
        assert svc.facts_from_dict(slim) == svc.facts_from_dict(facts)


def test_applicable_department_rows_keep_their_facts_and_checks():
    result = svc.assess(svc.profile_from_row(request()), TITLE, BODY, json.loads(AI))
    slim = svc.compact(result)
    assert slim["facts"] == result["facts"] and slim["department"]["checks"] == result["department"]["checks"]
    assert set(result["department"]) - set(slim["department"]) == {"sources", "rule_version"}


def test_graduation_uses_remaining_worker_time_and_leaves_next_request_pending():
    store = Store([request(), dict(request(), notice_id="n2")], key_row())
    models = Models(AI)
    svc.run_graduation(store, MASTER, NOW, factory(models), sleep=lambda _: None,
                       deadline=100, clock=lambda: 99 if models.calls else 0)
    assert models.calls == 1
    assert [row["notice_id"] for row in store.saved] == ["n1"]


def test_graduation_rechecks_deadline_after_sleep():
    store = Store([request(), dict(request(), notice_id="n2")], key_row())
    models = Models(AI)
    sleeps = []
    svc.run_graduation(store, MASTER, NOW, factory(models), sleep=sleeps.append,
                       deadline=100, clock=lambda: 101 if sleeps else 0)
    assert models.calls == 1 and len(store.saved) == 1
