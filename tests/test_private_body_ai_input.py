"""비공개 본문과 그림 글자는 화면에서만 감춘다. 두 업체(Gemini, Groq) 모두 AI 입력으로는 그대로 받는다."""

import json

import httpx
import pytest

from skku_notice import byok_judge as judge
from skku_notice.ai_providers import OpenAICompatClient
from tests.test_ai_worker_routing import GROQ_KEY, MASTER, NOW, AiStore, GroqGradStore, Net, ai_row, gem_row
from tests.test_byok_judge import Reply
from tests.test_grad_intern_service import AI as GRAD_AI
from tests.test_grad_intern_service import request as grad_request

BODY = "PRIVBODY 백엔드 인턴을 뽑아요.\nPRIVOCR 그림에서 읽은 지원 자격"
ITEM = {"notice_id": "linkareer-intern/1", "title": "Backend internship", "body": BODY}


class Store(AiStore):
    def __init__(self, provider):
        row = ai_row("u1", "groq", GROQ_KEY, "openai/gpt-oss-20b")
        super().__init__(gem_rows=[gem_row("u1")] if provider == "gemini" else [],
                         extra={"u1": [row]} if provider == "groq" else {})
        self._school, self._pending = [], [ITEM]
        self.translations = [{**ITEM, "attempts": 0}]


def capture(store):
    """업체로 나간 입력을 모은다."""
    sent = []

    class Capture(Net):
        def handle(self, request):
            sent.append(("groq", request.content.decode()))
            return super().handle(request)

    def gemini_factory(_key):
        class Models:
            def generate_content(self, **kwargs):
                sent.append(("gemini", json.dumps(str(kwargs["contents"]), ensure_ascii=False)))
                return Reply("{}")

        return type("Client", (), {"models": Models()})()

    judge.run_judging(store, MASTER, NOW, gemini_factory, sleep=lambda _: None,
                      provider_factory=Capture({}).factory)
    return sent


@pytest.mark.parametrize("provider", ["gemini", "groq"])
def test_periodic_judging_and_translation_read_private_body_and_picture_text(provider):
    sent = capture(Store(provider))
    assert {name for name, _ in sent} == {provider}
    inputs = [text for _, text in sent if "PRIVBODY" in text and "PRIVOCR" in text]
    assert len(inputs) >= 2, "판정과 번역 두 호출 모두"


@pytest.mark.parametrize("provider", ["gemini", "groq"])
def test_graduation_extraction_reads_private_body_and_picture_text(provider):
    from skku_notice import grad_intern_service as svc

    row = ai_row("u1", "groq", GROQ_KEY, "openai/gpt-oss-20b")
    row["used_on"] = "2026-11-10"
    requested = {**grad_request(), "body": grad_request()["body"] + "\n" + BODY}
    sent = []

    if provider == "groq":
        def handler(request):
            sent.append(request.content.decode())
            choice = {"message": {"content": GRAD_AI}, "finish_reason": "stop"}
            return httpx.Response(200, json={"choices": [choice]})

        http = httpx.Client(transport=httpx.MockTransport(handler))
        store = GroqGradStore([requested], [row])
        svc.run_graduation(store, MASTER, NOW.replace(day=10, month=11), client_factory=lambda k: None,
                           sleep=lambda s: None, provider_factory=lambda p, k: OpenAICompatClient(p, k, http))
    else:
        from tests.test_grad_intern_service import Store as GradStore

        def gemini_factory(_key):
            class Models:
                def generate_content(self, **kwargs):
                    sent.append(str(kwargs["contents"]))
                    return Reply(GRAD_AI)

            return type("Client", (), {"models": Models()})()

        store = GradStore([requested], gem_row("u1"))
        svc.run_graduation(store, MASTER, NOW.replace(day=10, month=11), client_factory=gemini_factory,
                           sleep=lambda s: None)
    assert sent and "PRIVBODY" in sent[0] and "PRIVOCR" in sent[0]
