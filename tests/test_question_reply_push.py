"""Reply pushes use claimed metadata and existing transport, with no network calls."""

import hashlib
import json
import re
from datetime import UTC, datetime
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from skku_notice import push_collection as worker

NOW = datetime(2026, 12, 8, 3, tzinfo=UTC)
QUESTION = "10000000-0000-0000-0000-000000000001"


def claimed(name="sent", count=1):
    return {
        "user_id": "question-owner", "subscription_id": name, "question_id": QUESTION,
        "notice_id": "school/1", "title": "공지 제목", "answer_count": count, "claim_token": f"claim-{name}",
        "endpoint": name, "p256dh": "test-public", "auth_secret": "test-auth",
        # Unexpected store fields must never reach the lock screen.
        "body": "private answer text", "author_id": "private answer author",
    }


class FakeStore:
    def __init__(self, names):
        self.names = names
        self.claimed = []
        self.marked = []
        self.removed = []

    def question_reply_candidates(self):
        return [{"subscription_id": name, "answer_count": 999} for name in self.names]

    def claim_question_reply(self, candidate):
        name = candidate["subscription_id"]
        self.claimed.append(name)
        if name == "skipped":
            return None
        row = claimed(name, count=2 if name == "sent" else 1)
        if name == "unsafe":
            row["notice_id"] = "bad\nidentifier"
        if name == "bad-question":
            row["question_id"] = "not-a-uuid"
        if name == "bad-count":
            row["answer_count"] = 0
        return row

    def mark_question_reply(self, claim, status):
        self.marked.append((claim["claim_token"], status))

    def remove_expired(self, subscription_id, user_id):
        self.removed.append((subscription_id, user_id))


@pytest.mark.parametrize("count,body", [
    (1, "내 댓글에 새 답글이 달렸습니다"),
    (3, "새 답글 3개가 달렸습니다"),
])
def test_compose(count, body):
    assert worker.compose_question_reply(claimed(count=count)) == ("공지 제목", body)


@pytest.mark.parametrize(
    "count,body", [(1, "동아리 모집 글에 새 댓글이 달렸습니다"), (3, "새 댓글 3개가 달렸습니다")])
def test_compose_club_comment(count, body):
    candidate = {**claimed(count=count), "kind": "club_comment"}
    assert worker.compose_question_reply(candidate) == ("공지 제목", body)


def test_club_comment_tag_is_fixed_per_notice(monkeypatch):
    tags = []
    monkeypatch.setattr(worker, "send_one", lambda *args, **kwargs: tags.append(kwargs["tag"]) or "sent")

    class Store(FakeStore):
        def claim_question_reply(self, candidate):
            row = claimed(candidate["subscription_id"])
            row["kind"] = "club_comment"
            row["question_id"] = str(uuid4())
            return row

    worker.run_question_reply_batch(Store(["sent", "sent"]), "key", "subject", NOW)
    # 서비스 워커는 qe:<64자 이하 영숫자·-> 만 댓글 알림으로 받는다.
    assert len(tags) == 2 and tags[0] == tags[1] and re.fullmatch(r"qe:[0-9a-zA-Z-]{1,64}", tags[0])


@pytest.mark.parametrize("app_url", [
    "http://skku-notice-platform.pages.dev/", "https://evil.test/",
    "https://skku-notice-platform.pages.dev.evil.test/", "https://skku-notice-platform.pages.dev@evil.test/",
    "https://user:password@skku-notice-platform.pages.dev/", "https://skku-notice-platform.pages.dev:444/",
    "https://skku-notice-platform.pages.dev:bad/", "https://skku-notice-platform.pages.dev/wrong",
    "https://skku-notice-platform.pages.dev/?notice=wrong", "https://skku-notice-platform.pages.dev/#fragment",
    "https://skku-notice-platform.pages.dev/\n", "javascript:alert(1)",
])
def test_reject_unsafe_app_urls(app_url):
    assert worker.question_reply_url(app_url, "school/1") is None


@pytest.mark.parametrize("notice_id", ["", "bad\nnotice", "bad notice", "x" * 513, None])
def test_reject_invalid_notice_ids(notice_id):
    assert worker.question_reply_url(worker.APP_URL, notice_id) is None


def test_url_encodes_notice_as_one_query_parameter():
    notice = "school/1&focus=evil#한글"
    url = worker.question_reply_url(worker.APP_URL, notice)
    assert parse_qs(urlsplit(url).query) == {"notice": [notice], "focus": ["questions"]}
    assert urlsplit(url).fragment == ""
    assert worker.question_reply_url(worker.APP_URL, "school/1") == (
        "https://skku-notice-platform.pages.dev/?notice=school%2F1&focus=questions"
    )


def test_batch_claims_before_send_uses_latest_count_and_handles_delivery_outcomes(monkeypatch):
    store = FakeStore([
        "skipped", "sent", "expired_404", "expired_410", "retry", "unsafe", "bad-question", "bad-count",
    ])
    payloads = []

    def transport(subscription, payload, *_):
        row = json.loads(payload)
        assert subscription["endpoint"] in store.claimed
        payloads.append(row)
        return subscription["endpoint"]

    monkeypatch.setattr(worker, "_send_payload", transport)
    assert worker.run_question_reply_batch(store, "test-key", "test-subject", NOW) == {
        "sent": 1, "expired": 2, "retry": 4, "skipped": 1,
    }
    assert store.marked == [("claim-sent", "sent"), ("claim-retry", "failed"), ("claim-unsafe", "failed"),
                            ("claim-bad-question", "failed"), ("claim-bad-count", "failed")]
    assert store.removed == [("expired_404", "question-owner"), ("expired_410", "question-owner")]
    assert payloads[0] == {
        "title": "공지 제목", "body": "새 답글 2개가 달렸습니다",
        "url": "https://skku-notice-platform.pages.dev/?notice=school%2F1&focus=questions",
        "tag": f"qe:{QUESTION}", "silent": False,
        "to": hashlib.sha256(b"skku-inbox:question-owner").hexdigest()[:16],
    }
    assert payloads[1]["body"] == "내 댓글에 새 답글이 달렸습니다"
    for payload in payloads:
        wire = json.dumps(payload)
        assert "private answer" not in wire and "question-owner" not in wire
        assert "author_id" not in payload and "answer_id" not in payload


def test_batch_is_bounded_and_empty_batch_does_not_send(monkeypatch):
    monkeypatch.setattr(worker, "send_one", lambda *args, **kwargs: "sent")
    store = FakeStore(["sent"] * 25)
    assert worker.run_question_reply_batch(store, "key", "subject", NOW)["sent"] == 20
    assert len(store.claimed) == 20
    monkeypatch.setattr(worker, "send_one", lambda *args, **kwargs: pytest.fail("unexpected send"))
    assert worker.run_question_reply_batch(FakeStore([]), "key", "subject", NOW) == {
        "sent": 0, "expired": 0, "retry": 0, "skipped": 0,
    }


def test_invalid_app_url_fails_claim_without_sending(monkeypatch):
    store = FakeStore(["sent"])
    monkeypatch.setattr(worker, "send_one", lambda *args, **kwargs: pytest.fail("unexpected send"))
    assert worker.run_question_reply_batch(store, "key", "subject", NOW, "https://evil.test/")["retry"] == 1
    assert store.marked == [("claim-sent", "failed")]


def test_store_uses_only_worker_rpcs(monkeypatch):
    store = object.__new__(worker.PushStore)
    calls = []

    class Response:
        def json(self):
            return []

    def request(method, path, **kwargs):
        calls.append((method, path, kwargs["json"]))
        return Response()

    monkeypatch.setattr(store, "_request", request)
    row = claimed()
    store.question_reply_candidates()
    store.claim_question_reply(row)
    store.mark_question_reply(row, "sent")
    assert calls == [
        ("POST", "rpc/list_question_reply_push_candidates", {"p_limit": 20}),
        ("POST", "rpc/claim_question_reply_push", {"p_user_id": "question-owner", "p_subscription_id": "sent",
                                               "p_question_id": QUESTION}),
        ("POST", "rpc/mark_question_reply_push", {"p_claim_token": "claim-sent", "p_status": "sent"}),
    ]


@pytest.mark.parametrize("outcome", ["sent", "retry", "exception"])
def test_main_runs_reply_batch_and_reports_failures_without_exposing_details(monkeypatch, capsys, outcome):
    class Store:
        def __init__(self, *args):
            pass

        def close(self):
            pass

    calls = []
    monkeypatch.setattr(worker, "PushStore", Store)
    monkeypatch.setattr(worker.Vapid, "from_string", lambda _: None)
    monkeypatch.setenv("VAPID_SUBJECT", "mailto:test@example.com")
    monkeypatch.setattr(worker.WorkerRun, "record", lambda *args: None)
    for name in ["run_deferred_batch", "run_batch", "run_saved_deadline_batch", "run_team_activity_batch"]:
        monkeypatch.setattr(worker, name, lambda *args: {"sent": 0, "expired": 0, "retry": 0})
    monkeypatch.setattr(worker, "run_canvas_batch", lambda *args: {"canvas_sent": 0, "canvas_failed": 0})
    monkeypatch.setattr(
        worker, "run_required_batch", lambda *args: {"required_sent": 0, "required_failed": 0},
    )

    def replies(*args):
        calls.append("replies")
        if outcome == "exception":
            raise RuntimeError("sensitive endpoint and credentials")
        return {"sent": int(outcome == "sent"), "expired": 0, "retry": int(outcome == "retry")}

    def feedback(*args):
        calls.append("feedback")
        return {"feedback_sent": 0, "feedback_retry": 0, "feedback_dropped": 0}

    monkeypatch.setattr(worker, "run_question_reply_batch", replies)
    monkeypatch.setattr(worker, "run_feedback_batch", feedback)
    assert worker.main() == int(outcome != "sent")
    assert calls == ["replies", "feedback"]
    output = capsys.readouterr().out
    assert "sensitive" not in output
    if outcome == "exception":
        assert "Question reply push batch error: RuntimeError" in output
        assert "question_reply_retry=-1" in output
    else:
        assert f"question_reply_sent={int(outcome == 'sent')}" in output
