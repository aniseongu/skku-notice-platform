"""바뀐 것이 없을 때만 무거운 DB 함수 호출을 건너뛰는지."""
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from skku_notice import byok_judge as judge
from skku_notice.call_gate import gated_call

NOW = datetime(2026, 12, 23, 3, 0, tzinfo=UTC)


class Calls:
    def __init__(self, count=0, complete=True):
        self.count, self.complete, self.n = count, complete, 0

    def __call__(self):
        self.n += 1
        return self.count, self.complete


def run(tmp_path, calls, signature="a", now=NOW):
    return gated_call(str(tmp_path), "x", now, lambda: signature, calls)


def test_skips_only_when_unchanged_and_within_interval(tmp_path):
    calls = Calls()
    run(tmp_path, calls)
    run(tmp_path, calls, now=NOW + timedelta(minutes=100))
    assert calls.n == 1
    run(tmp_path, calls, signature="b", now=NOW + timedelta(minutes=101))
    assert calls.n == 2


def test_safety_interval_is_counted_from_the_last_call(tmp_path):
    calls = Calls()
    for minutes in (0, 60, 110, 120):
        run(tmp_path, calls, now=NOW + timedelta(minutes=minutes))
    assert calls.n == 2


@pytest.mark.parametrize("calls", [Calls(count=3), Calls(complete=False)])
def test_copied_or_incomplete_result_is_called_again(tmp_path, calls):
    run(tmp_path, calls)
    run(tmp_path, calls)
    assert calls.n == 2


def test_failed_call_is_retried(tmp_path):
    calls = Calls()
    run(tmp_path, calls)

    def boom():
        raise RuntimeError

    with pytest.raises(RuntimeError):
        run(tmp_path, boom, signature="b")
    run(tmp_path, calls)   # 예전 서명으로 돌아와도 부른다
    assert calls.n == 2


@pytest.mark.parametrize("text", ["", "{", "[]", '{"signature": 1}', '{"signature": "x", "at": "nope"}'])
def test_corrupt_state_calls(tmp_path, text):
    calls = Calls()
    run(tmp_path, calls)
    (tmp_path / "gate-x.json").write_text(text)
    run(tmp_path, calls)
    assert calls.n == 2


def test_clock_moved_back_missing_folder_and_signature_failure_call(tmp_path):
    calls = Calls()
    run(tmp_path, calls)
    run(tmp_path, calls, now=NOW - timedelta(minutes=1))
    gated_call(None, "x", NOW, lambda: "a", calls)
    gated_call(str(tmp_path / "none"), "x", NOW, lambda: "a", calls)
    gated_call(str(tmp_path / "none"), "x", NOW, lambda: "a", calls)

    def broken():
        raise KeyError("content-range")

    gated_call(str(tmp_path), "x", NOW, broken, calls)
    gated_call(str(tmp_path), "x", NOW, broken, calls)
    assert calls.n == 7


@pytest.mark.parametrize("changed", [
    None, "rpc/notice_feed_signature", "user_notice_judgments", "user_notice_graduation_assessments",
    "user_source_subscriptions", "platform_sources", "user_notice_translations",
])
def test_store_reuse_calls_again_when_an_input_changes(tmp_path, changed):
    called, version = [], {}

    def respond(request):
        path = request.url.path.split("/rest/v1/")[1]
        if path == "rpc/reuse_duplicate_ai":
            called.append(path)
            return httpx.Response(200, json=0)
        value = version.get(path, 1)
        if path == "platform_sources":
            rows = [{"id": str(value), "external": False}] if request.url.params["offset"] == "0" else []
            return httpx.Response(200, json=rows)
        if path.startswith("rpc/"):
            return httpx.Response(200, json=[{"total": value}])
        return httpx.Response(200, json=[], headers={"content-range": f"*/{value}"})

    store = judge.JudgeStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(respond)
    store.state_dir = str(tmp_path)
    store.reuse_duplicates()
    if changed:
        version[changed] = 2
    store.reuse_duplicates()
    assert len(called) == (2 if changed else 1)


@pytest.mark.parametrize("changed", [
    None, "user_profiles", "user_notice_summaries", "platform_ocr_cache", "platform_notice_images",
    "user_byok_keys", "user_ai_keys",
])
def test_store_enqueue_calls_again_when_an_input_changes(tmp_path, changed):
    called, version = [], {}
    listed = {"platform_sources", "user_profiles", "user_byok_keys", "user_ai_keys"}

    def respond(request):
        path = request.url.path.split("/rest/v1/")[1]
        if path in ("rpc/enqueue_graduation_assessments", "rpc/requeue_graduation_after_summary"):
            called.append(path)
            return httpx.Response(200, json=0)
        value = version.get(path, 1)
        if path in listed:
            rows = [{"user_id": str(value)}] if request.url.params["offset"] == "0" else []
            return httpx.Response(200, json=rows)
        if path.startswith("rpc/"):
            return httpx.Response(200, json=[{"total": value}])
        return httpx.Response(200, json=[], headers={"content-range": f"*/{value}"})

    store = judge.JudgeStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(respond)
    store.state_dir = str(tmp_path)
    store.enqueue_graduation(10)
    if changed:
        version[changed] = 2
    store.enqueue_graduation(10)
    assert len(called) == (4 if changed else 2)
