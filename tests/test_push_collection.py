import hashlib
import json
from datetime import UTC, datetime

import pytest
import requests

from skku_notice import push_collection as worker

NOW = datetime(2026, 11, 7, tzinfo=UTC)


def candidate(subscription_id="device", url="https://www.skku.edu/notice"):
    return {
        "user_id": "user",
        "subscription_id": subscription_id,
        "notice_id": "school/1",
        "title": "공지",
        "url": url,
        "endpoint": "https://fcm.googleapis.com/fcm/send/test",
        "p256dh": "public",
        "auth_secret": "private",
    }


class MemoryStore:
    def __init__(self, candidates):
        self.items = candidates
        self.claims = []
        self.marks = []
        self.removed = []

    def candidates(self):
        return self.items

    def claim(self, item):
        self.claims.append(item["subscription_id"])
        return None if item["subscription_id"] == "already" else len(self.claims)

    def mark(self, claim_id, status, now):
        self.marks.append((claim_id, status, now))

    def remove_expired(self, subscription_id, user_id):
        self.removed.append((subscription_id, user_id))


def test_batch_claims_before_send_and_handles_results(monkeypatch):
    store = MemoryStore([candidate("already"), candidate("sent"), candidate("expired"), candidate("retry")])
    outcomes = iter(["sent", "expired", "retry"])
    monkeypatch.setattr(worker, "send_one", lambda *_args, **_kwargs: next(outcomes))
    assert worker.run_batch(store, "key", "https://example.com", NOW) == {
        "sent": 1,
        "expired": 1,
        "retry": 1,
        "skipped": 1,
    }
    assert store.marks == [(2, "sent", NOW), (4, "failed", NOW)]
    assert store.removed == [("expired", "user")]


def test_invalid_notice_url_is_not_sent_and_claim_is_bounded(monkeypatch):
    store = MemoryStore(
        [candidate("invalid", "https://evil.invalid/")] + [candidate(str(i)) for i in range(30)]
    )
    calls = []
    monkeypatch.setattr(worker, "send_one", lambda *_args, **_kwargs: calls.append(1) or "sent")
    counts = worker.run_batch(store, "key", "https://example.com", NOW)
    assert counts["retry"] == 1 and counts["sent"] == 19
    assert len(store.claims) == 20 and len(calls) == 19
    assert store.marks[0] == (1, "failed", NOW)


def test_external_intern_notices_are_sent_to_each_candidates_device(monkeypatch):
    linkareer = {**candidate('device-a', 'https://linkareer.com/activity/12345'),
                 'user_id': 'user-a', 'notice_id': 'linkareer-intern/12345',
                 'endpoint': 'https://fcm.googleapis.com/fcm/send/device-a'}
    jasoseol = {**candidate('device-b', 'https://jasoseol.com/recruit/67890'),
                'user_id': 'user-b', 'notice_id': 'jasoseol-intern/67890',
                'endpoint': 'https://fcm.googleapis.com/fcm/send/device-b'}
    store = MemoryStore([linkareer, jasoseol])
    sent = []
    monkeypatch.setattr(worker, 'send_one', lambda subscription, *_args, **kw:
                        sent.append((subscription['endpoint'], kw['url'], kw['user_id'])) or 'sent')
    assert worker.run_batch(store, 'key', 'https://example.com', NOW)['sent'] == 2
    assert sent == [
        (linkareer['endpoint'], linkareer['url'], 'user-a'),
        (jasoseol['endpoint'], jasoseol['url'], 'user-b'),
    ]
    assert store.marks == [(1, 'sent', NOW), (2, 'sent', NOW)]


@pytest.mark.parametrize('url', [
    'https://linkareer.com.evil.invalid/activity/1', 'https://evil.invalid@linkareer.com/activity/1',
    'http://linkareer.com/activity/1', 'https://linkareer.com:444/activity/1',
    'https://linkareer.com/activity/not-a-number', 'https://linkareer.com/redirect?url=https://evil.invalid',
    'https://jasoseol.com/recruit/1/extra', 'https://jasoseol.com.evil.invalid/recruit/1',
])
def test_unapproved_external_notice_urls_do_not_send(monkeypatch, url):
    store = MemoryStore([candidate('device', url)])
    sent = []
    monkeypatch.setattr(worker, 'send_one', lambda *_args, **_kwargs: sent.append(True))
    assert worker.run_batch(store, 'key', 'https://example.com', NOW)['retry'] == 1
    assert sent == []


def test_vapid_subject_is_normalized_to_what_py_vapid_accepts():
    from py_vapid import _check_sub

    assert worker.normalize_subject("https://example.pages.dev/") == "https://example.pages.dev"
    assert worker.normalize_subject(" mailto:admin@example.com ") == "mailto:admin@example.com"
    assert _check_sub(worker.normalize_subject("https://example.pages.dev/"))
    for bad in ("", "http://example.com", "https://", "https://example.com/path", "ftp://x.y"):
        with pytest.raises(ValueError):
            worker.normalize_subject(bad)


def test_message_puts_the_notice_title_first_and_never_says_only_new_notice():
    base = {"notice_id": "school/1", "title": "장학 안내", "source_name": "소프트웨어학과 공지"}
    # 학교 게시판 글은 제목 앞에 [게시판]을 붙이고(끝의 " 공지"는 뗀다) 본문에 게시판을 되풀이하지 않는다.
    assert worker.compose_message(base) == ("[소프트웨어학과] 장학 안내", "")
    # 첫 줄은 로그인 화면의 알림 예시와 같은 한 문장이다(이유와 마감).
    interested = {**base, "matched_words": ["인턴", "장학"], "deadline": "2026-11-09T14:59:00+00:00"}
    assert worker.compose_message(interested) == (
        "[소프트웨어학과] 장학 안내", "관심 키워드 인턴, 장학, 11월 9일(월) 마감입니다"
    )
    title, body = worker.compose_message(
        {**base, "kind": "changed", "change_kind": "제목", "deadline": "2026-11-09T03:30:00+00:00"}
    )
    assert title == "[소프트웨어학과] 장학 안내"
    assert body == "학교가 제목을 고쳤습니다\n11월 9일(월) 오후 12시 30분 마감입니다"
    assert worker.compose_message({**base, "kind": "changed"})[1].startswith("학교가 본문을 고쳤습니다")
    assert "새 공지" not in worker.compose_message({"notice_id": "school/2", "title": "t"})[1]


def test_new_notice_message_puts_the_ai_reason_first():
    base = {"notice_id": "school/1", "title": "장학 안내", "source_name": "소프트웨어학과 공지"}
    full = {**base, "ai_reason": "SW 개발 직무라 졸업요건에 맞아요", "matched_words": ["인턴"],
            "deadline": "2026-11-09T14:59:00+00:00"}
    assert worker.compose_message(full)[1] == (
        "SW 개발 직무라 졸업요건에 맞습니다\n관심 키워드 인턴, 11월 9일(월) 마감입니다"
    )
    no_keyword = {k: v for k, v in full.items() if k != "matched_words"}
    assert worker.compose_message(no_keyword)[1] == (
        "SW 개발 직무라 졸업요건에 맞습니다\n11월 9일(월) 마감입니다"
    )
    # 관련 없음·확인 필요 이유도 그대로 첫 줄에 간다. AI 문구가 없으면 키워드·마감 줄부터.
    reason_only = worker.compose_message({**base, "ai_reason": "기계 설비 업무예요"})
    assert reason_only[1] == "기계 설비 업무입니다"
    assert worker.compose_message({**base, "ai_reason": None, "matched_words": ["인턴"]})[1] == (
        "관심 키워드 인턴"
    )
    # 수정됨 알림에는 AI 문구를 넣지 않는다.
    assert "SW" not in worker.compose_message({**full, "kind": "changed"})[1]


def test_changed_claim_carries_kind_and_marker():
    seen = {}

    class Store(worker.PushStore):
        def __init__(self):
            pass

        def _request(self, method, path, **kwargs):
            seen.update(kwargs["json"])

            class R:
                def json(self):
                    return 1

            return R()

    Store().claim({"user_id": "u", "subscription_id": "d", "notice_id": "s/1", "kind": "changed",
                   "change_marker": "2026-11-07T00:00:00+00:00"})
    assert seen["p_kind"] == "changed" and seen["p_change_marker"] == "2026-11-07T00:00:00+00:00"
    seen.clear()
    Store().claim({"user_id": "u", "subscription_id": "d", "notice_id": "s/1"})
    assert "p_kind" not in seen


def test_external_posting_message_carries_the_judgment_reason_before_the_deadline():
    candidate = {
        "notice_id": "linkareer-intern/1",
        "title": "[회사] 백엔드 인턴",
        "source_name": "링커리어",
        "ai_reason": "서버 개발 직무예요",
        "deadline": "2026-11-09T14:59:00+00:00",
    }
    assert worker.compose_message(candidate) == (
        "[회사] 백엔드 인턴",
        "서버 개발 직무입니다\n11월 9일(월) 마감입니다\n링커리어",
    )


def test_device_canvas_mode_decides_which_alerts_a_device_gets():
    from skku_notice.push_collection import canvas_wanted

    matrix = {
        "off": {"summary": False, "deadline": False, "problem": False},
        "summary": {"summary": True, "deadline": False, "problem": True},
        "reminders": {"summary": True, "deadline": True, "problem": True},
        None: {"summary": True, "deadline": True, "problem": True},
    }
    for mode, kinds in matrix.items():
        for kind, wanted in kinds.items():
            assert canvas_wanted(mode, kind) is wanted, (mode, kind)


def test_feedback_mail_has_the_text_and_reply_to():
    from skku_notice.push_collection import feedback_mail

    row = {
        "kind": "bug", "body": "  로그인이   안 됩니다\n두 번째 줄 ",
        "reply_email": "me@example.com", "created_at": "t",
    }
    mail = feedback_mail(row)
    assert mail["subject"] == "[성공 문의] 버그: 로그인이 안 됩니다 두 번째 줄"
    assert "로그인이   안 됩니다\n두 번째 줄" in mail["text"]
    assert "답장 메일: me@example.com" in mail["text"]
    assert mail["reply_to"] == "me@example.com"
    plain = feedback_mail({"kind": "idea", "body": "다크 모드", "reply_email": None, "created_at": "x"})
    assert "reply_to" not in plain and "답장할 수 없습니다" in plain["text"]


def test_feedback_batch_marks_only_sent_rows_and_needs_key_and_address(monkeypatch):
    from datetime import UTC, datetime

    from skku_notice import push_collection as pc

    marked, posted = [], []

    class FakeStore:
        def feedback_pending(self):
            return [
                {"id": "f1", "kind": "question", "body": "하나"},
                {"id": "f2", "kind": "question", "body": "둘"},
                {"id": "f3", "kind": "question", "body": "셋", "reply_email": "a,b@c.de"},
            ]

        def mark_feedback(self, feedback_id, now):
            marked.append(feedback_id)

    class Response:
        def __init__(self, status):
            self.status_code = status

    def fake_post(url, headers, json, timeout):
        posted.append((url, headers["Authorization"], json["to"], json["subject"]))
        return Response({1: 200, 2: 500, 3: 422}.get(len(posted), 200))

    monkeypatch.setattr(pc.requests, "post", fake_post)
    now = datetime.now(UTC)
    sender = "성공 <onboarding@resend.dev>"
    counts = pc.run_feedback_batch(FakeStore(), "re_key", "owner@example.com", sender, now)
    # 1번은 보냄, 2번은 서버 오류라 다시, 3번은 글 때문에 거부(422)라 넘긴다(막힌 글이 뒤를 막지 않게).
    assert counts == {"feedback_sent": 1, "feedback_retry": 1, "feedback_dropped": 1}
    assert marked == ["f1", "f3"]
    assert posted[0][:3] == ("https://api.resend.com/emails", "Bearer re_key", ["owner@example.com"])

    class Untouched:
        def feedback_pending(self):
            raise AssertionError("읽지 않아야 한다")

    nothing = {"feedback_sent": 0, "feedback_retry": 0, "feedback_dropped": 0}
    assert pc.run_feedback_batch(Untouched(), "", "owner@example.com", "x", now) == nothing
    assert pc.run_feedback_batch(Untouched(), "re_key", "", "x", now) == nothing
    assert pc.run_feedback_batch(Untouched(), "re_key", "not-an-email", "x", now) == nothing


def test_reply_to_only_uses_plain_addresses():
    from skku_notice.push_collection import feedback_mail

    for bad in ["a,b@c.de", "x<y>@z.wx", "a b@c.de", "한글@도메인.한국", "a@b", "a@@b.cd"]:
        row = {"kind": "bug", "body": "x", "reply_email": bad, "created_at": "t"}
        assert "reply_to" not in feedback_mail(row), bad
    address = "first.last+tag@sub.example.co.kr"
    good = feedback_mail({"kind": "bug", "body": "x", "reply_email": address, "created_at": "t"})
    assert good["reply_to"] == address



def test_deadline_line_matches_the_login_example_and_handles_events():
    label = worker._deadline_label
    assert label("2026-12-05T14:59:00+00:00") == "12월 5일(토) 마감입니다"  # 23:59는 시각을 적지 않는다
    assert label("2026-12-05T09:00:00+00:00", "마감") == "12월 5일(토) 오후 6시 마감입니다"
    assert label("2026-12-09T05:00:00+00:00", "일정") == "12월 9일(수) 오후 2시 일정입니다"
    assert label("2026-12-09T00:00:00+00:00", "일정") == "12월 9일(수) 일정입니다"  # 시각 없는 일정(09:00)
    assert label("2026-12-09T01:30:00+00:00", "일정") == "12월 9일(수) 오전 10시 30분 일정입니다"


def test_school_notice_with_ai_deadline_reads_like_the_login_example():
    reason = "소프트웨어학과 학생이 지원할 수 있는 개발 인턴입니다"
    title, body = worker.compose_message({
        "notice_id": "cse/1", "source_name": "소프트웨어학과 공지",
        "title": "겨울방학 소프트웨어 인턴 모집 안내",
        "ai_reason": reason, "matched_words": ["인턴"], "kind": "new_notice",
        "deadline": "2026-12-05T14:59:00+00:00", "deadline_kind": "마감"})
    assert title == "[소프트웨어학과] 겨울방학 소프트웨어 인턴 모집 안내"
    assert body == f"{reason}\n관심 키워드 인턴, 12월 5일(토) 마감입니다"


class RequiredStore:
    def __init__(self, rows, devices):
        self.rows, self.device_list = rows, devices
        self.marked, self.removed, self.touched = [], [], []

    def required_reminders(self):
        return self.rows

    def devices(self, user_id):
        return self.device_list.get(user_id, [])

    def mark_required(self, user_id, missing_key):
        self.marked.append((user_id, missing_key))

    def touch_required(self, user_id, missing_key):
        self.touched.append((user_id, missing_key))

    def remove_expired(self, subscription_id, user_id):
        self.removed.append((subscription_id, user_id))


def _device(device_id, user_id):
    endpoint = "https://fcm.googleapis.com/fcm/send/x"
    return {"id": device_id, "user_id": user_id, "endpoint": endpoint, "p256dh": "p", "auth_secret": "a"}


def test_canvas_push_passes_the_device_recipient(monkeypatch):
    class Store(RequiredStore):
        def canvas_alerts(self):
            return [{"id": "alert", "user_id": "u1", "title": "수업", "body": "본문",
                     "url": "https://canvas.skku.edu/", "kind": "summary", "attempts": 0}]

        def mark_canvas(self, alert_id, status, attempts, now):
            self.marked.append((alert_id, status, attempts, now))

    store = Store([], {"u1": [_device("d1", "u1")]})
    sent = []
    monkeypatch.setattr(worker, "send_one", lambda *args, **kwargs: sent.append(kwargs) or "sent")
    assert worker.run_canvas_batch(store, "key", "https://example.com", NOW)["canvas_sent"] == 1
    assert [(message["tag"], message["user_id"]) for message in sent] == [("canvas:alert", "u1")]


def test_required_message_names_missing_items():
    title = "필요한 정보를 채워 주세요"
    assert worker.required_message(["학교 정보", "인턴십"])[0] == title
    body = worker.required_message(["학교 정보", "인턴십"])[1]
    assert body == "앱을 열고 학교 정보, 인턴십만 고르면 됩니다"


def test_required_batch_sends_to_every_device_marks_once_and_removes_expired(monkeypatch):
    rows = [
        {"user_id": "u1", "missing": ["AI 키"], "missing_key": "AI 키"},
        {"user_id": "u2", "missing": ["인턴십"], "missing_key": "인턴십"},
        {"user_id": "u3", "missing": ["주전공"], "missing_key": "주전공"},
    ]
    devices = {
        "u1": [_device("d1", "u1"), _device("d2", "u1")],
        "u2": [_device("d3", "u2")],
        "u3": [_device("d4", "u3")],
    }
    store = RequiredStore(rows, devices)
    results = {"d1": "sent", "d2": "expired", "d3": "retry", "d4": "expired"}
    sent = []

    def fake(subscription, *_args, **kwargs):
        sent.append((kwargs["tag"], kwargs["url"], kwargs["user_id"]))
        return results[f"d{len(sent)}"]

    monkeypatch.setattr(worker, "send_one", fake)
    counts = worker.run_required_batch(store, "key", "https://example.com", NOW)
    assert counts == {"required_sent": 1, "required_failed": 2}
    assert store.marked == [("u1", "AI 키")]  # 실패한 계정은 표시하지 않아 다음 실행에서 다시 시도한다
    assert store.removed == [("d2", "u1"), ("d4", "u3")]
    assert sent == [("required", worker.APP_URL, user_id) for user_id in ("u1", "u1", "u2", "u3")]


def test_required_batch_without_devices_or_rows_does_nothing(monkeypatch):
    monkeypatch.setattr(worker, "send_one", lambda *a, **k: pytest.fail("no send"))
    none = {"required_sent": 0, "required_failed": 0}
    assert worker.run_required_batch(RequiredStore([], {}), "k", "s", NOW) == none
    store = RequiredStore([{"user_id": "u", "missing": ["AI 키"], "missing_key": "AI 키"}], {})
    assert worker.run_required_batch(store, "k", "s", NOW) == {"required_sent": 0, "required_failed": 1}
    assert store.marked == []


def test_required_batch_failed_send_only_records_the_attempt(monkeypatch):
    row = {"user_id": "u1", "missing": ["AI 키"], "missing_key": "AI 키"}
    store = RequiredStore([row], {"u1": [_device("d1", "u1")]})
    monkeypatch.setattr(worker, "send_one", lambda *args, **kwargs: "retry")
    counts = worker.run_required_batch(store, "key", "mailto:x@example.com", datetime.now(UTC))
    assert counts == {"required_sent": 0, "required_failed": 1}
    assert store.marked == [] and store.touched == [("u1", "AI 키")]


def test_main_reports_required_batch_error_as_failure_but_finishes_other_batches(monkeypatch, capsys):
    class Store:
        def __init__(self, *args):
            pass

        def close(self):
            pass

        def saved_deadline_reminders(self):
            return []

        def question_reply_candidates(self):
            return []

        def team_activity_candidates(self):
            return []

    calls = []
    monkeypatch.setattr(worker, "PushStore", Store)
    monkeypatch.setattr(worker.Vapid, "from_string", lambda key: None)
    monkeypatch.setattr(worker, "run_deferred_batch", lambda *a: {"sent": 0, "expired": 0, "retry": 0})
    monkeypatch.setattr(worker, "run_batch", lambda *a: {"sent": 0, "expired": 0, "retry": 0, "skipped": 0})
    monkeypatch.setattr(worker, "run_canvas_batch", lambda *a: {"canvas_sent": 0, "canvas_failed": 0})

    def broken(*args):
        raise RuntimeError("secret endpoint https://fcm.example/abc")

    def feedback(*args):
        calls.append("feedback")
        return {"feedback_sent": 0, "feedback_retry": 0, "feedback_dropped": 0}

    monkeypatch.setattr(worker, "run_required_batch", broken)
    monkeypatch.setattr(worker, "run_feedback_batch", feedback)
    monkeypatch.setenv("VAPID_SUBJECT", "mailto:x@example.com")
    assert worker.main() == 1
    out = capsys.readouterr().out
    assert calls == ["feedback"]
    assert "Required reminder batch error: RuntimeError" in out and "fcm.example" not in out
    assert "required_failed=-1" in out


class DeferredStore(MemoryStore):
    def __init__(self, groups):
        super().__init__([])
        self.groups = list(groups)
        self.deferred_at = []
        self.in_flight = {}

    def defer_quiet_pushes(self, now):
        self.deferred_at.append(now)

    def claim_deferred_pushes(self, now):
        if not self.groups:
            return []
        group = self.groups.pop(0)
        self.in_flight[group["claim_token"]] = group["candidates"]
        return [group]

    def mark_deferred_pushes(self, token, status):
        self.marks.append((token, status, len(self.in_flight.pop(token))))


@pytest.fixture
def digest_messages(monkeypatch):
    messages = []

    def capture(**kwargs):
        messages.append(kwargs["data"].encode())
        response = requests.Response()
        response.status_code = 201
        return response

    monkeypatch.setattr(worker.platform_push, "valid_subscription", lambda _subscription: True)
    monkeypatch.setattr(worker.platform_push, "webpush", capture)
    return messages


@pytest.mark.parametrize(("utc", "date"), [
    ("2026-11-22T14:59:59+00:00", "2026-11-22"),
    ("2026-11-22T15:00:00+00:00", "2026-11-23"),
    ("2026-11-22T23:00:00+00:00", "2026-11-23"),
])
@pytest.mark.parametrize("silent", [True, False])
def test_deferred_digest_sends_first_three_titles(digest_messages, utc, date, silent):
    now = datetime.fromisoformat(utc)
    items = [
        {**candidate(), "notice_id": f"school/{i}", "title": f"안내 {i}", "silent": i < 4 or silent}
        for i in range(1, 5)
    ]
    store = DeferredStore([
        {"claim_token": "12345678-first", "candidates": items},
        {"claim_token": "87654321-second", "candidates": items},
    ])

    assert worker.run_deferred_batch(store, "key", "subject", now)["sent"] == 2
    first, second = map(json.loads, digest_messages)
    assert first == {
        "to": hashlib.sha256(b"skku-inbox:user").hexdigest()[:16],
        "title": "밤사이 알림 4건", "body": "안내 1\n안내 2\n안내 3",
        "url": worker.APP_URL + "?view=settings&section=inbox",
        "tag": f"digest:{date}:12345678",
        "silent": silent,
        "items": [
            {
                "id": item["notice_id"], "title": item["title"],
                "url": item["url"], "tag": f"notice:{item['notice_id']}",
            }
            for item in items
        ],
    }
    assert second == {**first, "tag": f"digest:{date}:87654321"}
    assert store.marks == [("12345678-first", "sent", 4), ("87654321-second", "sent", 4)]
    assert worker.run_deferred_batch(store, "key", "subject", now)["sent"] == 0
    assert len(digest_messages) == 2


def test_deferred_digest_keeps_twenty_items_within_the_utf8_budget(digest_messages):
    title = '학😀"\\\n' * 60
    items = [
        {**candidate(url=f"https://www.skku.edu/notice/{i}"), "notice_id": f"school/{i}", "title": title}
        for i in range(1, 25)
    ]
    store = DeferredStore([{"claim_token": "12345678", "candidates": items}])

    assert worker.run_deferred_batch(store, "key", "subject", NOW)["sent"] == 1
    [encoded] = digest_messages
    assert 3700 < len(encoded) <= worker.DIGEST_MAX_BYTES
    payload = json.loads(encoded)
    assert payload["title"] == "밤사이 알림 24건"
    assert [item["id"] for item in payload["items"]] == [f"school/{i}" for i in range(1, 21)]
    for item in payload["items"]:
        assert 0 < len(item["title"]) < len(title)
        assert title.startswith(item["title"])


def test_deferred_digest_skips_urls_that_are_untrusted_or_cannot_fit(digest_messages):
    items = [
        {**candidate(url="https://evil.example/notice"), "notice_id": "school/2"},
        {**candidate(url="https://www.skku.edu/" + "a" * 4000), "notice_id": "school/3"},
        candidate(),
    ]
    store = DeferredStore([{"claim_token": "12345678", "candidates": items}])
    assert worker.run_deferred_batch(store, "key", "subject", NOW)["sent"] == 1
    payload = json.loads(digest_messages[0])
    assert payload["title"] == "밤사이 알림 3건"
    assert payload["items"] == [{
        "id": "school/1", "title": "공지", "url": items[2]["url"], "tag": "notice:school/1",
    }]


def test_one_deferred_reminder_keeps_its_individual_notification(monkeypatch):
    notice = {**candidate("phone"), "days_before": 1, "days_remaining": 0, "silent": True}
    store = DeferredStore([{"claim_token": "phone", "candidates": [notice]}])
    messages = []
    monkeypatch.setattr(worker, "send_one", lambda *a, **kw: messages.append(kw) or "sent")

    after_noon = datetime.fromisoformat("2026-11-23T04:00:00+00:00")
    assert worker.run_deferred_batch(store, "key", "subject", after_noon)["sent"] == 1
    assert messages == [{
        "user_id": "user", "title": "공지", "body": "오늘 마감입니다\nschool",
        "url": notice["url"], "tag": "notice:school/1", "silent": True,
    }]
    assert store.marks == [("phone", "sent", 1)]


def test_no_deferred_items_keeps_ordinary_send_unchanged(monkeypatch):
    store = DeferredStore([])
    store.items = [candidate()]
    messages = []
    monkeypatch.setattr(worker, "send_one", lambda *a, **kw: messages.append(kw) or "sent")

    assert worker.run_deferred_batch(store, "key", "subject", NOW)["sent"] == 0
    assert messages == []
    assert worker.run_batch(store, "key", "subject", NOW)["sent"] == 1
    assert messages[0]["tag"] == "notice:school/1"
    assert store.marks == [(1, "sent", NOW)]


def test_deferred_push_failure_and_expiration_are_handled_per_device(monkeypatch):
    store = DeferredStore([
        {"claim_token": "failed", "candidates": [candidate("phone")]},
        {"claim_token": "gone", "candidates": [candidate("laptop")]},
    ])
    outcomes = iter(["retry", "expired"])
    monkeypatch.setattr(worker, "send_one", lambda *a, **kw: next(outcomes))

    assert worker.run_deferred_batch(store, "key", "subject", NOW) == {"sent": 0, "expired": 1, "retry": 1}
    assert store.marks == [("failed", "failed", 1)]
    assert store.removed == [("laptop", "user")]


@pytest.mark.parametrize(("now", "lists_candidates"), [
    ("2026-11-22T15:00:00+00:00", False),  # KST midnight
    ("2026-11-22T23:59:59+00:00", False),
    ("2026-11-23T00:00:00+00:00", True),
    ("2026-11-23T02:59:59+00:00", True),
    ("2026-11-23T03:00:00+00:00", False),
])
def test_saved_deadline_worker_only_lists_during_kst_morning(now, lists_candidates):
    calls = []

    class Store:
        def saved_deadline_reminders(self):
            calls.append(True)
            return []

    assert worker.run_saved_deadline_batch(Store(), "key", "subject", datetime.fromisoformat(now)) == {
        "sent": 0, "expired": 0, "retry": 0, "skipped": 0,
    }
    assert bool(calls) is lists_candidates


def test_saved_deadline_batch_uses_claimed_payload_and_existing_push_outcomes(monkeypatch):
    marked = []
    removed = []
    sent = []

    class Store:
        def saved_deadline_reminders(self):
            return [
                {"subscription_id": name, "days_before": days}
                for name, days in [("already", 3), ("finished", 1), ("sent", 3),
                                   ("expired", 1), ("retry", 1), ("unsafe", 3)]
            ]

        def claim_saved_deadline(self, row):
            name = row["subscription_id"]
            if name in {"already", "finished"}:
                return None
            url = "https://example.com/unapproved" if name == "unsafe" else "https://www.skku.edu/notice"
            return {
                **candidate(name, url),
                "days_before": row["days_before"],
                "claim_id": name,
                "attempt_count": 2,
                "source_name": "학과 공지",
                "silent": name == "sent",
                "endpoint": name,
            }

        def mark_saved_deadline(self, claim, status):
            marked.append((claim["claim_id"], claim["attempt_count"], status))

        def remove_expired(self, device, user):
            removed.append((device, user))

    def send(subscription, *_args, **payload):
        sent.append(payload)
        return subscription["endpoint"]

    monkeypatch.setattr(worker, "send_one", send)
    assert worker.run_saved_deadline_batch(Store(), "key", "subject", NOW) == {
        "sent": 1, "expired": 1, "retry": 2, "skipped": 2,
    }
    assert marked == [("sent", 2, "sent"), ("retry", 2, "failed"), ("unsafe", 2, "failed")]
    assert removed == [("expired", "user")]
    assert sent[0] == {
        "title": "공지", "body": "마감까지 3일 남았습니다\n학과 공지",
        "url": "https://www.skku.edu/notice", "tag": "notice:school/1", "user_id": "user", "silent": True,
    }
    assert sent[1]["body"] == "마감까지 1일 남았습니다\n학과 공지"
    assert sent[1]["silent"] is False


def test_club_follow_candidate_is_sent_with_the_app_deep_link(monkeypatch):
    follow = {**candidate("follower", "https://forms.gle/abc123"), "notice_id": "club-campus/123",
              "title": "패거리 부원 모집"}
    sent = []
    monkeypatch.setattr(worker, "send_one", lambda *_a, **kw: sent.append(kw) or "sent")
    store = MemoryStore([follow, {**follow, "subscription_id": "bad", "notice_id": "club-campus/../x"}])
    counts = worker.run_batch(store, "key", "https://example.com", NOW)
    assert counts["sent"] == 1 and counts["retry"] == 1
    assert sent[0]["url"] == "https://skku-notice-platform.pages.dev/?notice=club-campus%2F123"
    assert sent[0]["tag"] == "notice:club-campus/123"
    assert store.marks[0] == (1, "sent", NOW)
