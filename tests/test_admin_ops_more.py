import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import httpx
import pytest
import requests

from skku_notice import ai_users, platform_push, push_collection, scheduled_collection, server_status
from skku_notice.ai_providers import ProviderError

NOW = datetime(2026, 12, 6, 10, tzinfo=UTC)
SECRET = "fixture-secret-https://device.example/private"


@pytest.fixture
def mock_store(monkeypatch):
    def build(cls, respond):
        store = cls("https://fake.supabase.co", "sb_secret_fixture")
        store.client.close()
        store.client = httpx.Client(
            base_url="https://fake.supabase.co/rest/v1/",
            transport=httpx.MockTransport(respond),
        )
        return store

    return build


@pytest.mark.parametrize("code, expected", [("57014", "57014"), ("PGRST202", None), (["57014"], None)])
def test_push_candidate_error_keeps_only_an_allowed_sqlstate(monkeypatch, mock_store, capsys, code, expected):
    recorded = []

    def respond(request):
        name = request.url.path.rsplit("/", 1)[-1]
        if name == "list_notice_push_candidates":
            return httpx.Response(500, json={"code": code, "message": SECRET, "detail": SECRET})
        if name == "admin_record_ops_run":
            recorded.append(json.loads(request.content))
            return httpx.Response(204)
        return httpx.Response(200, json=[])

    store = mock_store(push_collection.PushStore, respond)
    monkeypatch.setattr(push_collection, "PushStore", lambda *args: store)
    monkeypatch.setattr(push_collection.Vapid, "from_string", lambda key: None)
    monkeypatch.setenv("VAPID_SUBJECT", "https://example.test")
    assert push_collection.main() == 1

    [payload] = recorded
    assert payload["p_worker"] == "push"
    run = payload["p_run"]
    assert run["stage"] == "candidate_lookup"
    assert run["kind"] == "StoreError"
    assert run["sqlstate"] == expected
    assert 0 <= run["candidate_ms"] <= run["duration_ms"]
    assert SECRET not in str(payload) + capsys.readouterr().out


@pytest.mark.parametrize("telemetry_down", [False, True])
def test_push_records_expirations_and_preserves_delivery(monkeypatch, mock_store, capsys, telemetry_down):
    calls = []
    candidate = dict(
        endpoint=SECRET, auth_secret=SECRET, p256dh=SECRET, title="Fixture",
        user_id="fake-user", notice_id="school/1", url="https://skku.edu/school/1",
    )
    candidates = [dict(candidate, subscription_id=i) for i in ("gone-404", "gone-410", "delivered")]

    def respond(request):
        name = request.url.path.rsplit("/", 1)[-1]
        calls.append((request.method, name, json.loads(request.content) if request.content else None))
        if name == "list_notice_push_candidates":
            return httpx.Response(200, json=candidates)
        if name == "claim_notice_push":
            return httpx.Response(200, json=9)
        if name == "admin_record_ops_run" and telemetry_down:
            return httpx.Response(500, json={"message": SECRET})
        if request.method == "GET" or name in {
            "claim_deferred_pushes", "list_required_info_reminders", "list_saved_deadline_reminders",
            "list_question_reply_push_candidates", "list_team_activity_push_candidates",
        }:
            return httpx.Response(200, json=[])
        return httpx.Response(204)

    store = mock_store(push_collection.PushStore, respond)
    results = iter([404, 410, 201])

    def deliver(**kwargs):
        response = requests.Response()
        response.status_code = next(results)
        if response.status_code == 410:
            raise platform_push.WebPushException(SECRET, response=response)
        return response

    monkeypatch.setattr(platform_push, "valid_subscription", lambda subscription: True)
    monkeypatch.setattr(platform_push, "webpush", deliver)
    monkeypatch.setattr(push_collection, "PushStore", lambda *args: store)
    monkeypatch.setattr(push_collection.Vapid, "from_string", lambda key: None)
    monkeypatch.setenv("VAPID_SUBJECT", "https://example.test")
    assert push_collection.main() == 0

    assert [name for method, name, _ in calls if method == "DELETE"] == ["user_push_subscriptions"] * 2
    assert [body["status"] for method, _, body in calls if method == "PATCH"] == ["sent"]
    _, name, payload = calls[-1]
    assert name == "admin_record_ops_run"
    assert payload["p_run"]["expired_404"] == payload["p_run"]["expired_410"] == 1
    assert "stage" not in payload["p_run"]
    out = capsys.readouterr()
    assert ("운영 기록 실패" in out.err) == telemetry_down
    assert SECRET not in str(payload) + out.out + out.err


@pytest.mark.parametrize("board_down,purge_down,recheck_down", [
    ("rest", False, False), (False, False, False), (True, False, False), (True, True, False),
    (False, False, True),
])
def test_crawl_records_board_and_purge_results(
    monkeypatch, mock_store, capsys, board_down, purge_down, recheck_down,
):
    job = scheduled_collection
    recorded = []

    def respond(request):
        path = request.url.path.rsplit("/", 1)[-1]
        if path == "purge_expired_data":
            if purge_down:
                return httpx.Response(500, json={"code": "57014", "message": SECRET})
            return httpx.Response(200, json={"notices": 0, "fabricated": 12})
        if path == "admin_record_ops_run":
            recorded.append(json.loads(request.content))
            return httpx.Response(500, json={"message": SECRET})
        return httpx.Response(200, json=[])

    store = mock_store(job.NoticeStore, respond)
    settings = dict(user_agent="fixture", timeout_seconds=2, sources=[
        {"id": "school", "name": "School", "url": "https://skku.edu/school", "kind": "skku-cms"},
    ])

    def fetch_list(*args):
        if board_down == "rest":
            raise job.RestingError(SECRET)
        if board_down:
            raise job.FetchError(SECRET)
        return "<html></html>"

    def fetch_detail(*args):
        raise job.FetchError(SECRET)

    stamp = (datetime.now(UTC) - timedelta(hours=4)).isoformat()
    recheck_rows = [
        {"id": f"school/{n}", "source_id": "school", "url": f"https://www.skku.edu/notice/{n}",
         "first_seen": stamp, "fetched_at": stamp}
        for n in (1, 2)
    ] if recheck_down else []
    monkeypatch.setattr(job, "NoticeStore", lambda *args: store)
    monkeypatch.setattr(job.yaml, "safe_load", lambda raw: settings)
    monkeypatch.setattr(job, "fetch_list", fetch_list)
    monkeypatch.setattr(job, "fetch_detail", fetch_detail)
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    monkeypatch.setattr(job, "parse_list", lambda *a: [])
    monkeypatch.setattr(store, "recheck_pool", lambda *_: (recheck_rows, set()))
    monkeypatch.setattr(job, "recently_collected", lambda *a, **kw: False)
    assert job.main([]) == int(board_down is True)

    [payload] = recorded
    assert payload["p_worker"] == "crawl"
    assert payload["p_run"]["board_failures"] == ({"school": "FetchError"} if board_down is True else {})
    if board_down == "rest":
        assert payload["p_run"]["kind"] == "RestingError"
    assert payload["p_run"]["recheck_failures"] == ({"school": 2} if recheck_down else {})
    purge = payload["p_run"]["purge"]
    assert purge["ok"] is not purge_down
    if purge_down:
        assert purge["sqlstate"] == "57014"
    else:
        assert purge["counts"] == {"notices": 0}
    out = capsys.readouterr()
    assert "운영 기록 실패" in out.err
    assert SECRET not in str(payload) + out.out + out.err


def test_status_failure_is_recorded_without_response_details(monkeypatch, mock_store, capsys):
    calls = []

    def respond(request):
        calls.append((request.url.path.rsplit("/", 1)[-1], json.loads(request.content)))
        return httpx.Response(500, json={"code": "57014", "message": SECRET})

    store = mock_store(scheduled_collection.NoticeStore, respond)
    monkeypatch.setattr(server_status, "NoticeStore", lambda *args: store)
    monkeypatch.setattr(server_status, "collect", lambda: {})
    assert server_status.main() == 1
    assert [name for name, _ in calls] == ["admin_record_server_status", "admin_record_ops_run"]
    run = calls[-1][1]["p_run"]
    assert (run["stage"], run["kind"], run["sqlstate"]) == ("snapshot_save", "StoreError", "57014")
    assert SECRET not in str(calls) + capsys.readouterr().err


def test_ai_records_only_aggregate_limits_once_at_close(monkeypatch, mock_store, capsys):
    recorded = []

    def respond(request):
        recorded.append((request.url.path, json.loads(request.content)))
        return httpx.Response(500, json={"message": SECRET})

    store = mock_store(scheduled_collection.NoticeStore, respond)
    updates = []
    monkeypatch.setattr(store, "update_ai_key", lambda *args: updates.append(args), raising=False)
    monkeypatch.setattr(ai_users, "decrypt_api_key", lambda *args: SECRET)

    def limited(**kwargs):
        raise ProviderError(429, "rate_limit")

    client = SimpleNamespace(models=SimpleNamespace(generate_content=limited))
    ai = ai_users.build_user_ai(
        store, SECRET, "fake-user", {
            "gemini": {"used_today": 30, "used_on": "2026-12-06", "ciphertext": SECRET},
            "groq": {"ciphertext": SECRET},
        }, "2026-12-06", NOW, 30,
        gemini_client_for=lambda key: pytest.fail("capped Gemini key used"),
        provider_client_for=lambda *args: client,
    )
    with pytest.raises(ProviderError):
        ai.client.generate_content(contents="fixture")
    ai.settle(store, NOW)
    ai.settle(store, NOW)
    assert len(updates) == 1 and updates[0][2]["used_today"] == 1
    assert recorded == []
    store.close()
    store.close()
    [(path, payload)] = recorded
    assert path.endswith("/rpc/admin_record_ops_ai_limits")
    assert payload == {"p_counts": [
        {"day": "2026-12-06", "provider": "gemini", "local_cap": 1},
        {"day": "2026-12-06", "provider": "groq", "http_429": 1},
    ]}
    out = capsys.readouterr()
    assert "운영 기록 실패" in out.err
    assert SECRET not in str(payload) + out.err


def _push_run(monkeypatch, mock_store, canvas_failed=0, feedback_retry=0, required_failed=0, saved_retry=0):
    recorded = []

    def respond(request):
        name = request.url.path.rsplit("/", 1)[-1]
        if name == "admin_record_ops_run":
            recorded.append(json.loads(request.content))
            return httpx.Response(204)
        if name == "claim_deferred_pushes":
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[])

    store = mock_store(push_collection.PushStore, respond)
    monkeypatch.setattr(push_collection, "PushStore", lambda *args: store)
    monkeypatch.setattr(push_collection.Vapid, "from_string", lambda key: None)
    monkeypatch.setattr(push_collection, "run_canvas_batch",
                        lambda *a, **k: {"canvas_sent": 0, "canvas_failed": canvas_failed})
    monkeypatch.setattr(push_collection, "run_required_batch",
                        lambda *a, **k: {"required_sent": 0, "required_failed": required_failed})
    monkeypatch.setattr(push_collection, "run_saved_deadline_batch",
                        lambda *a, **k: {"sent": 0, "expired": 0, "retry": saved_retry})
    monkeypatch.setattr(push_collection, "run_feedback_batch", lambda *a, **k: {
        "feedback_sent": 0, "feedback_retry": feedback_retry, "feedback_dropped": 0})
    monkeypatch.setenv("VAPID_SUBJECT", "https://example.test")
    code = push_collection.main()
    [payload] = recorded
    return code, payload["p_run"]


@pytest.mark.parametrize("kwargs, stage", [
    ({"canvas_failed": 2}, "canvas_send"), ({"feedback_retry": 1}, "feedback_mail"),
])
def test_push_partial_canvas_or_feedback_failure_is_recorded_without_changing_exit(
    monkeypatch, mock_store, kwargs, stage,
):
    code, run = _push_run(monkeypatch, mock_store, **kwargs)
    assert code == 0  # exit policy is unchanged
    assert (run["stage"], run["kind"], run["partial"]) == (stage, "DeliveryFailed", True)


@pytest.mark.parametrize("kwargs, stage", [
    ({"required_failed": 1}, "required"), ({"saved_retry": 1}, "saved_deadline"),
])
def test_push_reminder_failure_overrides_partial_canvas_failure(monkeypatch, mock_store, kwargs, stage):
    code, run = _push_run(monkeypatch, mock_store, canvas_failed=2, **kwargs)
    assert code == 1
    assert (run["stage"], run["kind"]) == (stage, "DeliveryFailed")
    assert "partial" not in run


def test_push_clean_run_has_no_failure(monkeypatch, mock_store):
    code, run = _push_run(monkeypatch, mock_store)
    assert code == 0 and "kind" not in run and "partial" not in run


def test_worker_record_carries_only_a_valid_systemd_invocation_id(monkeypatch, mock_store):
    sent = []
    store = mock_store(scheduled_collection.NoticeStore,
                       lambda r: sent.append(json.loads(r.content)) or httpx.Response(204))
    good = "0123456789abcdef0123456789ABCDEF"
    monkeypatch.setenv("INVOCATION_ID", good)
    scheduled_collection.WorkerRun("push").record(store)
    monkeypatch.setenv("INVOCATION_ID", "not-hex; drop")
    scheduled_collection.WorkerRun("push").record(store)
    monkeypatch.delenv("INVOCATION_ID")
    scheduled_collection.WorkerRun("push").record(store)
    assert sent[0]["p_run"]["invocation_id"] == good.lower()
    assert "invocation_id" not in sent[1]["p_run"] and "invocation_id" not in sent[2]["p_run"]


def test_status_snapshot_exposes_only_a_valid_invocation_id():
    unit = server_status.unit_status({"InvocationID": "0123456789ABCDEF0123456789abcdef"}, None)
    assert unit["invocation_id"] == "0123456789abcdef0123456789abcdef"
    assert server_status.unit_status({"InvocationID": "../x"}, None)["invocation_id"] is None
    assert server_status.unit_status({}, None)["invocation_id"] is None
