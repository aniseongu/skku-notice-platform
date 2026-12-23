# ruff: noqa: E501
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

from skku_notice import byok_judge, school_ai
from skku_notice.judge import LANGUAGE_RULE, SUMMARY_FORMAT


class Client:
    def __init__(self, items):
        self.items, self.systems, self.payloads, self.models = items, [], [], self

    def generate_content(self, model, contents, config):
        self.systems.append(config.system_instruction)
        payload = json.loads(contents[0].text)
        self.payloads.append(payload)
        ids = [n["id"] for n in payload.get("notices") or payload["postings"]]
        return SimpleNamespace(text=json.dumps({"items": [i for i in self.items if i["id"] in ids]}))


def test_club_batch_uses_club_prompt_and_parses_verdict_summary_deadline():
    deadline = (datetime.now(UTC) + timedelta(days=5)).replace(microsecond=0).isoformat()
    client = Client([{"id": "club-campus/1", "verdict": "maybe", "reason": "면접을 거쳐 뽑아요",
                      "summary": "코딩 동아리가 부원을 뽑아요\n전공 무관이에요\n신청서를 내요",
                      "deadline_kind": "마감", "deadline_at": deadline}])
    out = school_ai.judge_school_notices([{"id": "club-campus/1", "title": "t 부원 모집", "body": "b"}], "m", "k", client=client)
    assert client.systems == [school_ai.CLUB_SYSTEM + LANGUAGE_RULE + SUMMARY_FORMAT]
    result = out["club-campus/1"]
    assert (result.verdict, result.reason, result.deadline_kind) == ("maybe", "면접을 거쳐 뽑아요", "마감")
    assert result.summary.count("\n") == 2 and result.deadline


def test_school_batch_keeps_school_prompt():
    client = Client([])
    school_ai.judge_school_notices([{"id": "cse-notice/1", "title": "t", "body": "b"}], "m", "k", client=client)
    assert client.systems == [school_ai.SYSTEM + LANGUAGE_RULE + SUMMARY_FORMAT]


def test_admission_year_is_read_from_profile():
    assert "admission_year" in byok_judge.PROFILE_COLUMNS
    assert byok_judge.build_judge_profile({"admission_year": 2024}) == {"admission_year": 2024}


def test_worker_never_mixes_club_and_school_and_only_clubs_get_admission_year():
    from tests.test_byok_judge import MASTER, NOW, FakeClient, FakeStore, key_row

    school = [{"notice_id": n, "title": "t", "body": "b"} for n in ("sw/1", "club-campus/1")]
    echo = Client([{"id": n, "verdict": "relevant", "reason": "지원할 수 있어요"} for n in ("sw/1", "club-campus/1")])
    client = FakeClient(None)
    client.models = echo
    store = FakeStore([key_row("user-a")], pending=[], school=school, profile={"year": 1, "admission_year": 2026})
    counts = byok_judge.run_judging(store, MASTER, NOW, lambda _key: client, sleep=lambda _s: None)
    assert counts["judged"] == 2
    assert [[n["id"] for n in p["notices"]] for p in echo.payloads] == [["sw/1"], ["club-campus/1"]]
    assert echo.payloads[0]["profile"] == {"year": 1}
    assert echo.payloads[1]["profile"] == {"year": 1, "admission_year": 2026}
    assert echo.systems[1].startswith(school_ai.CLUB_SYSTEM)


def test_clubs_are_judged_after_internships_and_do_not_hold_them_back():
    from tests.test_byok_judge import MASTER, NOW, FakeClient, FakeStore, key_row

    rows = [{"notice_id": n, "title": "t", "body": "b"} for n in ("club-campus/1", "club-campus/2")]
    ids = ["sw/1", "ext/1", "club-campus/1", "club-campus/2"]
    echo = Client([{"id": n, "verdict": "relevant", "reason": "지원할 수 있어요"} for n in ids])
    client = FakeClient(None)
    client.models = echo
    store = FakeStore([key_row("user-a")], pending=[{"notice_id": "ext/1", "title": "t", "body": "b"}],
                      school=[{"notice_id": "sw/1", "title": "t", "body": "b"}, *rows])
    byok_judge.run_judging(store, MASTER, NOW, lambda _key: client, sleep=lambda _s: None)
    assert [[n["id"] for n in p.get("notices") or p["postings"]] for p in echo.payloads] == [
        ["sw/1"], ["ext/1"], ["club-campus/1", "club-campus/2"]]
    assert not byok_judge.refill_school_left(SimpleNamespace(pending_school=lambda _u: rows), "user-a")
