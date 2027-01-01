import json
from pathlib import Path

from skku_notice.formal import formal

CASES = json.loads((Path(__file__).parent / "fixtures" / "formal-cases.json").read_text(encoding="utf-8"))


def test_stored_polite_text_becomes_formal():
    assert [formal(text) for text, _ in CASES["change"]] == [to for _, to in CASES["change"]]


def test_uncertain_endings_questions_and_quotes_stay():
    assert [formal(text) for text in CASES["keep"]] == CASES["keep"]
