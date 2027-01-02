import hashlib
import json
import re
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import httpx
import pytest

from skku_notice import ocr_collection as job

NOW = datetime(2026, 11, 7, tzinfo=UTC)


class MemoryStore:
    def __init__(self):
        self.image = {
            "notice_id": "school/1",
            "image_url": "https://www.skku.edu/image.png",
            "status": "pending",
        }
        self.cache = {}
        self.marked = []
        self.present = True
        self.removed = False
        self.cutoff = None
        self.started = []
        self.deferred = []

    def discover(self, *, deadline=None):
        pass

    def candidate(self, cutoff):
        self.cutoff = cutoff
        return self.image

    def current_image(self, notice_id, image_url):
        return self.present

    def remove_image(self, notice_id, image_url):
        self.removed = True

    def start_attempt(self, notice_id, image_url, now):
        self.started.append((notice_id, image_url, now))

    def defer_attempt(self, notice_id, image_url, now, previous):
        self.deferred.append((notice_id, image_url, now, previous))

    def cached(self, digest):
        return digest in self.cache

    def save_cache(self, digest, text):
        self.cache[digest] = text

    def mark(self, notice_id, image_url, now, digest, *, was_ready):
        self.marked.append((notice_id, image_url, now, digest, was_ready))

    def skip_permanently(self, notice_id, image_url, *, was_ready):
        self.image = None


def test_shared_ocr_is_cached_by_image_hash(monkeypatch):
    store = MemoryStore()
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: SimpleNamespace(data=b"image"))
    calls = []
    monkeypatch.setattr(job, "read_images", lambda images, **_kwargs: calls.append(images) or "한국어 공지")
    assert job.run_one(store, "test", NOW) == "processed"
    assert list(store.cache.values()) == ["한국어 공지"]
    assert job.run_one(store, "test", NOW) == "cached"
    assert len(calls) == 1
    assert store.cutoff == NOW - timedelta(hours=24)


def test_old_ready_ocr_is_kept_until_bytes_change(monkeypatch):
    store = MemoryStore()
    old_content = b"old image"
    old_digest = hashlib.sha256(old_content).hexdigest()
    store.image.update(status="ready", content_sha256=old_digest, engine_version="legacy")
    content = iter([old_content, b"replacement"])
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: SimpleNamespace(data=next(content)))
    calls = []
    monkeypatch.setattr(job, "read_images", lambda images, **_kwargs: calls.extend(images) or "새 공지")

    assert job.run_one(store, "test", NOW) == "cached"
    assert store.started and not store.marked and not store.cache and not calls
    assert store.image["engine_version"] == "legacy"
    assert job.run_one(store, "test", NOW) == "processed"
    new_digest = hashlib.sha256(b"replacement").hexdigest()
    assert calls == [b"replacement"]
    assert store.cache == {new_digest: "새 공지"}
    assert store.marked[0][-2:] == (new_digest, True)


def test_cache_reads_and_writes_use_the_new_engine_version():
    client = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    requests = []
    client.client._transport = httpx.MockTransport(
        lambda request: requests.append(request) or httpx.Response(200, json=[])
    )
    try:
        client.candidate(NOW)
        assert "content_sha256" in requests[0].url.params["select"].split(",")
        client.cached("digest")
        assert requests[1].url.params["engine_version"] == f"eq.{job.ENGINE_VERSION}"
        client.save_cache("digest", "새 공지")
        assert json.loads(requests[2].content)[0]["engine_version"] == job.ENGINE_VERSION
        assert job.ENGINE_VERSION.endswith("-tiled-v3")
    finally:
        client.close()


def test_user_added_board_ocr_uses_pinned_image_fetch_and_cache(monkeypatch):
    store = MemoryStore()
    store.image["notice_id"] = "shared-123/1"
    def reject_unsafe(*_args, **_kwargs):
        raise AssertionError("unsafe fetch")

    monkeypatch.setattr(job, "fetch_image", reject_unsafe)
    monkeypatch.setattr(job, "fetch_shared_image", lambda _url: b"image")
    monkeypatch.setattr(job, "read_images", lambda _images, **_kwargs: "한국어 공지")
    assert job.run_one(store, "test", NOW) == "processed"
    assert list(store.cache.values()) == ["한국어 공지"]
    assert job.run_one(store, "test", NOW) == "cached"


def test_stale_images_are_removed_without_fetching(monkeypatch):
    store = MemoryStore()
    store.present = False
    monkeypatch.setattr(
        job, "fetch_image", lambda *_, **__: (_ for _ in ()).throw(AssertionError("unexpected fetch"))
    )
    assert job.run_one(store, "test", NOW) == "stale"
    assert store.removed


def test_attempt_is_recorded_before_a_worker_crash(monkeypatch):
    store = MemoryStore()
    attempt = (store.image["notice_id"], store.image["image_url"], NOW)

    def checked_fetch(*_, **__):
        assert store.started == [attempt]
        return SimpleNamespace(data=b"image")

    def crash(_images, **_kwargs):
        assert store.started == [attempt]
        raise RuntimeError("interrupted")

    monkeypatch.setattr(job, "fetch_image", checked_fetch)
    monkeypatch.setattr(job, "read_images", crash)

    with pytest.raises(RuntimeError, match="interrupted"):
        job.run_one(store, "test", NOW)
    assert store.marked == []


def test_worker_does_not_download_if_attempt_cannot_be_persisted(monkeypatch):
    def request_failed(request):
        assert request.method == "PATCH"
        assert json.loads(request.content) == {"last_attempt_at": NOW.isoformat()}
        return httpx.Response(500)

    def unexpected_fetch(*args, **kwargs):
        pytest.fail("download started before the attempt was persisted")

    store = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(request_failed)
    monkeypatch.setattr(store, "candidate", lambda _cutoff: MemoryStore().image)
    monkeypatch.setattr(store, "current_image", lambda *_args: True)
    monkeypatch.setattr(job, "fetch_image", unexpected_fetch)
    try:
        with pytest.raises(job.StoreError):
            job.run_one(store, "test", NOW, discover=False)
    finally:
        store.close()


def test_rejected_url_and_bad_image_are_permanent(monkeypatch):
    store = MemoryStore()
    store.image["image_url"] = "https://sticorp.recruiter.co.kr/a?token=secret"
    assert job.run_one(store, "test", NOW) == "skipped"
    assert job.run_one(store, "test", NOW) == "idle"
    store = MemoryStore()
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: SimpleNamespace(data=b"bad"))
    assert job.run_one(store, "test", NOW) == "skipped"
    assert job.run_one(store, "test", NOW) == "idle"


def test_image_without_text_is_permanent_skip(monkeypatch):
    from io import BytesIO

    from PIL import Image

    payload = BytesIO()
    Image.new("RGB", (64, 64), "white").save(payload, format="PNG")
    store = MemoryStore()
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: SimpleNamespace(data=payload.getvalue()))
    monkeypatch.setattr(job, "read_images", lambda _images, **_kwargs: "")
    assert job.run_one(store, "test", NOW) == "skipped"
    assert job.run_one(store, "test", NOW) == "idle"


def test_failed_refresh_preserves_last_good_result(monkeypatch):
    store = MemoryStore()
    store.image["status"] = "ready"
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: None)
    assert job.run_one(store, "test", NOW) == "failed"
    assert store.marked[0][-2:] == (None, True)

    client = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    requests = []
    client.client._transport = httpx.MockTransport(
        lambda request: requests.append(request) or httpx.Response(204)
    )
    try:
        client.mark("school/1", "https://www.skku.edu/image.png", NOW, None, was_ready=True)
        body = json.loads(requests[0].content)
        assert set(body) == {"last_attempt_at"}
    finally:
        client.close()


def test_discovery_only_enqueues_public_image_strings_without_resetting_status():
    import json

    client = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    requests = []

    def respond(request):
        if request.method == "POST" and "/rpc/" in request.url.path:
            return httpx.Response(404, json={})   # DB 함수가 없는 환경: 예전 조회로 같은 결과를 낸다
        requests.append(request)
        if request.method == "GET" and "fetched_at" in request.url.params:
            return httpx.Response(200, json=[{
                "id": "shared-123/1", "source_id": "shared-123", "images": ["https://www.skku.edu/old.png"],
                "body": "", "first_seen": "2026-11-07T00:00:00Z",
            }])
        if request.method == "GET":
            return httpx.Response(
                200,
                json=[
                    {
                        "id": "school/1",
                        "images": ["https://www.skku.edu/a.png", None],
                        "body": "",
                        "first_seen": "2026-11-07T00:00:00Z",
                    },
                    {"id": "school/2", "images": ["https://www.skku.edu/b.png"],
                     "body": "안내문", "first_seen": None},
                ],
            )
        return httpx.Response(201)

    client.client._transport = httpx.MockTransport(respond)
    try:
        client.discover()
        assert json.loads(requests[3].content) == [
            {
                "notice_id": "school/1",
                "image_url": "https://www.skku.edu/a.png",
                "priority": 0,
                "notice_seen_at": "2026-11-07T00:00:00Z",
            },
            {
                "notice_id": "shared-123/1",
                "image_url": "https://www.skku.edu/old.png",
                "priority": 0,
                "notice_seen_at": "2026-11-07T00:00:00Z",
            },
        ]
        assert "resolution=merge-duplicates" in requests[3].headers["prefer"]
    finally:
        client.close()


def test_queued_image_is_skipped_when_notice_now_has_text():
    client = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    client.client._transport = httpx.MockTransport(lambda _: httpx.Response(
        200, json=[{"images": ["https://www.skku.edu/a.png"], "body": "공지 내용"}]))
    try:
        assert not client.current_image("school/1", "https://www.skku.edu/a.png")
    finally:
        client.close()


def test_batch_reuses_worker_and_stops_when_queue_is_empty(monkeypatch):
    store = MemoryStore()
    results = iter(["processed", "cached", "failed", "idle"])
    calls = []
    monkeypatch.setattr(job.time, "sleep", lambda _seconds: None)

    def run_one(_store, _agent, _now, *, discover, deadline, first_in_run, fetch_stats):
        calls.append((discover, deadline))
        return next(results)

    monkeypatch.setattr(job, "run_one", run_one)
    assert job.run_batch(store, "test", NOW) == {
        "processed": 1, "cached": 1, "failed": 1, "skipped": 0, "stale": 0, "deferred": 0,
        "fetch_attempted": 0, "fetch_failed": 0,
    }
    assert calls == [(False, calls[0][1])] * 4


def _expiring_store(monkeypatch):
    store = MemoryStore()
    previous = (NOW - timedelta(days=2)).isoformat()
    store.image.update(status="ready", last_attempt_at=previous, content_sha256="old")
    state = {"clock": 1, "seen": []}

    def read(images, *, deadline):
        state["seen"].append(deadline)
        if len(state["seen"]) == 1:
            state["clock"] = deadline
            raise job.OCRDeadlineExceeded
        return "새 공지"

    monkeypatch.setattr(job.time, "monotonic", lambda: state["clock"])
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: SimpleNamespace(data=b"new image"))
    monkeypatch.setattr(job, "read_images", read)
    return store, previous, state


def test_image_cut_by_earlier_images_is_restored_for_next_run(monkeypatch):
    store, previous, state = _expiring_store(monkeypatch)
    state["clock"] = 1 + job.BATCH_SECONDS - 5  # Earlier images used the budget.
    assert job.run_one(store, "test", NOW, deadline=1 + job.BATCH_SECONDS, first_in_run=False) == "deferred"
    assert store.deferred == [(*store.started[0], previous)]
    assert not store.marked and not store.cache
    assert store.image["content_sha256"] == "old"


def test_image_alone_over_budget_keeps_attempt_time_and_logs_digest(monkeypatch, capsys):
    store, previous, state = _expiring_store(monkeypatch)
    counts = job.run_batch(store, "test", NOW)
    assert counts["deferred"] == 1 and counts["failed"] == counts["skipped"] == 0
    assert state["seen"] == [1 + job.BATCH_SECONDS]
    assert store.deferred == []  # last_attempt_at stays at the attempt time: retried after 24 h.
    assert store.started == [(store.started[0][0], store.started[0][1], NOW)]
    out = capsys.readouterr().out
    assert "exceeded the run budget alone" in out and "http" not in out
    assert not store.marked and not store.cache


def test_expired_discovery_leaves_the_queue_untouched(monkeypatch):
    store = MemoryStore()

    def discover(*, deadline):
        assert deadline == 1 + job.BATCH_SECONDS
        raise job.OCRDeadlineExceeded

    monkeypatch.setattr(job.time, "monotonic", lambda: 1)
    monkeypatch.setattr(store, "discover", discover)
    assert not any(job.run_batch(store, "test", NOW).values())
    assert not store.started and store.cutoff is None


@pytest.mark.parametrize("previous", [None, (NOW - timedelta(days=2)).isoformat()])
def test_defer_restores_only_the_current_attempt(previous):
    client = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    requests = []
    client.client._transport = httpx.MockTransport(
        lambda request: requests.append(request) or httpx.Response(204)
    )
    try:
        client.defer_attempt("school/1", "https://www.skku.edu/image.png", NOW, previous)
        assert requests[0].url.params["last_attempt_at"] == f"eq.{NOW.isoformat()}"
        assert json.loads(requests[0].content) == {"last_attempt_at": previous}
    finally:
        client.close()


def test_exceeding_the_tile_limit_downscales_instead_of_skipping(monkeypatch):
    from io import BytesIO

    from PIL import Image

    with Image.new("1", (6500, 6500)) as image, BytesIO() as payload:
        image.save(payload, format="PNG")
        data = payload.getvalue()
    store = MemoryStore()
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: SimpleNamespace(data=data))
    monkeypatch.setattr(job, "read_images", lambda images, *, deadline: "큰 그림 글자")
    assert job.run_one(store, "test", NOW) == "processed"
    assert store.marked and store.cache


def test_줄표만_있는_본문은_글자가_없는_것으로_본다():
    from skku_notice.ocr_collection import has_readable_text

    assert not has_readable_text("—\n—\n—\n—\n—")
    assert not has_readable_text(None)
    assert has_readable_text("넷마블네오 AI 인턴십 모집")


def test_인턴_공고는_본문에_회사_이름과_기간과_업무가_모자라면_그림을_읽는다():
    from skku_notice.ocr_collection import wants_image_text

    thin = {"id": "jasoseol-intern/1", "source_id": "jasoseol-intern", "title": "AI 인턴십",
            "body": "자세한 내용은 아래 그림을 참고하세요"}
    full = {"id": "jasoseol-intern/2", "source_id": "jasoseol-intern", "title": "[넷마블네오] 인턴",
            "body": "모집 직무: 게임 기획\n근무 기간: 2027.01.04 ~ 2027.03.31"}
    school = {"id": "skku/3", "source_id": "skku-notice", "title": "장학 안내",
              "body": "장학금 신청 방법을 알려 드립니다"}
    assert wants_image_text(thin, {"jasoseol-intern"})
    assert not wants_image_text(full, {"jasoseol-intern"})
    assert not wants_image_text(school, {"jasoseol-intern"})


def test_read_until_complete_adds_missed_lines_and_stops_when_complete(monkeypatch):
    from skku_notice import ocr
    calls = []
    second = "처음 줄\n근무시간: 1일 8시간, 주 5일"
    def read(_images, *, sensitive=False, **_kwargs):
        calls.append(sensitive)
        return second

    monkeypatch.setattr(ocr, "read_images", read)
    monkeypatch.setattr(ocr, "_tesseract", lambda images, **_kwargs: calls.append("tess") or "")
    text = ocr.read_until_complete([b"x"], "처음 줄", lambda t: "1일 8시간" in t)
    assert text.splitlines() == ["처음 줄", "근무시간: 1일 8시간, 주 5일"]
    assert calls == [True]  # 충분해져서 tesseract는 부르지 않는다


def test_read_until_complete_survives_a_failing_step_and_keeps_earlier_text(monkeypatch):
    from skku_notice import ocr

    def boom(images, sensitive=False, **_kwargs):
        raise RuntimeError("메모리 부족")
    monkeypatch.setattr(ocr, "read_images", boom)
    monkeypatch.setattr(ocr, "_tesseract", lambda images, **_kwargs: "보조 도구가 읽은 줄")
    text = ocr.read_until_complete([b"x"], "처음 줄", lambda t: False)
    assert text.splitlines() == ["처음 줄", "보조 도구가 읽은 줄"]
    assert ocr.read_until_complete([b"x"], "처음 줄", lambda t: True) == "처음 줄"


def test_lacks_work_hours_reads_hours_written_without_spaces():
    from skku_notice.grad_intern_facts import lacks_work_hours
    assert lacks_work_hours("인턴", "근무지역: 서울") is True
    assert lacks_work_hours("인턴", "근무시간: 09:00~18:00 (1일8시간, 주5일)") is False


def test_a_duplicate_with_readable_body_skips_image_text_but_an_image_only_duplicate_does_not():
    from skku_notice.ocr_collection import skips_as_duplicate

    class Store:
        def __init__(self, loser):
            self.loser = loser

        def is_duplicate_loser(self, notice_id):
            return self.loser

    readable = {"id": "biz/9", "body": "장학금 신청 안내입니다. 기간을 확인하세요."}
    image_only = {"id": "ja/1", "body": "—"}
    assert skips_as_duplicate(Store(True), readable) is True    # 먼저 본 글이 있고 본문이 있다
    assert skips_as_duplicate(Store(False), readable) is False   # 대표 글은 읽는다
    assert skips_as_duplicate(Store(True), image_only) is False  # 본문이 비면 그림이 내용이라 읽는다


def test_logo_image_is_skipped_without_fetch(monkeypatch, capsys):
    store = MemoryStore()
    store.image["image_url"] = (
        "https://www.skku.edu/x/business_employment_companies/images/1/logo.png"
    )
    monkeypatch.setattr(
        job, "fetch_image", lambda *_, **__: (_ for _ in ()).throw(AssertionError("fetched"))
    )
    assert job.run_one(store, "test", NOW) == "skipped"
    assert job.run_one(store, "test", NOW) == "idle"
    assert "non-content image" in capsys.readouterr().out
    assert job.is_non_content_image("https://x.com/a/business_employment_companies/b.png")
    assert not job.is_non_content_image("https://x.com/a/notice/b.png")


def test_oversized_download_is_permanent_with_log(monkeypatch, capsys):
    from skku_notice.fetch import ImageTooLarge

    store = MemoryStore()
    store_image_url = store.image["image_url"]

    def too_large(*_, **kwargs):
        assert kwargs.get("raise_too_large") is True
        raise ImageTooLarge("body")

    monkeypatch.setattr(job, "fetch_image", too_large)
    assert job.run_one(store, "test", NOW) == "skipped"
    assert job.run_one(store, "test", NOW) == "idle"
    out = capsys.readouterr().out
    assert "file too large" in out
    assert hashlib.sha256(store_image_url.encode()).hexdigest()[:12] in out
    assert "https://" not in out and "image.png" not in out


def test_single_download_failure_and_permanent_skips_do_not_signal_outage(monkeypatch):
    store = MemoryStore()
    monkeypatch.setattr(job, "fetch_image", lambda *_, **__: None)
    counts = job.run_batch(store, "test", NOW, limit=1)
    assert counts["failed"] == counts["fetch_attempted"] == counts["fetch_failed"] == 1
    store = MemoryStore()
    store.image["image_url"] = "https://x.com/business_employment_companies/l.png"
    assert job.run_batch(store, "test", NOW)["failed"] == 0  # 영구 건너뜀은 exit 0


def test_download_limit_raises_only_when_asked(monkeypatch):
    from skku_notice import fetch

    assert fetch.MAX_IMAGE_BYTES >= 10 * 1024 * 1024

    class Resp:
        status_code = 200
        headers = {"Content-Type": "image/webp", "Content-Length": str(fetch.MAX_IMAGE_BYTES + 1)}

        def raise_for_status(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    class Client:
        def __init__(self, **kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def stream(self, *a, **k):
            return Resp()

    import pytest as _pt
    monkeypatch.setattr(fetch, "_validate_notice_url", lambda *a, **k: None)
    monkeypatch.setattr(fetch.httpx, "Client", Client)
    if True:
        assert fetch.fetch_image("https://www.skku.edu/a.webp", "ua") is None
        with _pt.raises(fetch.ImageTooLarge):
            fetch.fetch_image("https://www.skku.edu/a.webp", "ua", raise_too_large=True)


def test_tollgate_embedded_image_is_read_from_the_page(monkeypatch):
    import base64

    png = b"\x89PNG\r\n\x1a\n" + b"x" * 30
    view = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=" + "a" * 32
    page = ('<div class="v_wrap"><div class="txt_wrap"><img src="data:text/html;base64,PHA+">'
            f'<img src="data:image/png;base64,{base64.b64encode(png).decode()}"></div></div>')
    store = MemoryStore()
    store.image["notice_id"] = "tollgate-notice/1"
    from skku_notice import tollgate
    data = f"data:image/png;base64,{base64.b64encode(png).decode()}"
    store.image["image_url"] = tollgate.embedded_ref(view, data)
    requested = []
    def no_url_fetch(*_a, **_k):
        raise AssertionError("no url fetch")

    monkeypatch.setattr(job, "fetch_image", no_url_fetch)
    monkeypatch.setattr(job, "fetch_detail", lambda url, *_: requested.append(url) or page)
    seen = []
    monkeypatch.setattr(job, "read_images", lambda images, **_kwargs: seen.extend(images) or "운영 일정")
    assert job.run_one(store, "test", NOW) == "processed"
    assert requested == [view] and seen == [png]


def test_tollgate_embedded_references_must_point_at_a_view_page():
    view = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=" + "a" * 32
    ref = view + "#embedded-image-" + "0123456789abcdef"
    assert job.allowed_image_url(ref, shared=False)
    assert not job.allowed_image_url(ref, shared=True)
    for bad in (view + "#embedded-image-1", view + "#other", ref + "0",
                "https://tollgate.skku.edu/main/board/notice/index.do#embedded-image-0123456789abcdef"):
        assert not job.allowed_image_url(bad, shared=False)


def test_discovery_reads_school_pictures_before_internship_posting_pictures():
    import json

    client = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    sent = []

    def respond(request):
        if request.method == "POST" and "/rpc/" in request.url.path:
            return httpx.Response(404, json={})
        if request.method == "GET" and request.url.path.endswith("platform_sources"):
            return httpx.Response(200, json=[{"id": "linkareer"}])
        if request.method == "GET" and "fetched_at" in request.url.params:
            return httpx.Response(200, json=[])
        if request.method == "GET":
            return httpx.Response(200, json=[
                {"id": "linkareer/1", "source_id": "linkareer", "title": "인턴", "images": ["https://www.skku.edu/x.png"],
                 "body": "", "first_seen": "2026-11-07T01:00:00Z"},
                {"id": "school/1", "source_id": "school", "title": "공지", "images": ["https://www.skku.edu/y.png"],
                 "body": "", "first_seen": "2026-11-07T00:00:00Z"}])
        sent.append(json.loads(request.content))
        return httpx.Response(201)

    client.client._transport = httpx.MockTransport(respond)
    try:
        client.discover()
        priorities = {row["notice_id"]: row["priority"] for row in sent[0]}
        assert priorities == {"school/1": 0, "linkareer/1": 1}
    finally:
        client.close()


def _fetch_fails(monkeypatch, kind):
    def fetch(*_args, failure=None, **_kwargs):
        failure.append(kind)

    monkeypatch.setattr(job, "fetch_image", fetch)


@pytest.mark.parametrize("kind", ["not-image", "http-404", "http-410"])
def test_suspect_fetch_failure_needs_confirmation_after_24h(monkeypatch, capsys, kind):
    store = MemoryStore()
    _fetch_fails(monkeypatch, kind)
    assert job.run_one(store, "test", NOW) == "failed"
    checkpoint = store.marked[-1][2]
    assert NOW <= checkpoint < NOW + timedelta(seconds=2)
    store.image["last_attempt_at"] = checkpoint.isoformat()
    assert job.run_one(store, "test", NOW + timedelta(days=1, seconds=2)) == "skipped"
    assert store.image is None
    assert f"fetch {kind}" in capsys.readouterr().out


def test_different_fetch_failure_does_not_confirm_the_previous_kind(monkeypatch):
    store = MemoryStore()
    _fetch_fails(monkeypatch, "not-image")
    assert job.run_one(store, "test", NOW) == "failed"
    store.image["last_attempt_at"] = store.marked[-1][2].isoformat()
    _fetch_fails(monkeypatch, "http-404")
    assert job.run_one(store, "test", NOW + timedelta(days=2)) == "failed"
    store.image["last_attempt_at"] = store.marked[-1][2].isoformat()
    assert job.run_one(store, "test", NOW + timedelta(days=4)) == "skipped"


def test_same_day_fetch_failure_does_not_count_as_confirmation(monkeypatch):
    store = MemoryStore()
    _fetch_fails(monkeypatch, "http-410")
    assert job.run_one(store, "test", NOW) == "failed"
    store.image["last_attempt_at"] = store.marked[-1][2].isoformat()
    assert job.run_one(store, "test", NOW + timedelta(hours=23)) == "failed"
    assert store.image is not None


def test_suspect_fetch_failure_preserves_ready_cache(monkeypatch):
    store = MemoryStore()
    store.image.update(status="ready", content_sha256="old", engine_version="legacy")
    _fetch_fails(monkeypatch, "not-image")
    assert job.run_one(store, "test", NOW) == "failed"
    assert store.marked[-1][-2:] == (None, True)
    assert store.image["content_sha256"] == "old"


@pytest.mark.parametrize("interruption", ["timeout", "success"])
def test_other_outcome_clears_suspect_fetch_evidence(monkeypatch, interruption):
    store = MemoryStore()
    _fetch_fails(monkeypatch, "http-404")
    assert job.run_one(store, "test", NOW) == "failed"
    store.image["last_attempt_at"] = store.marked[-1][2].isoformat()
    if interruption == "timeout":
        _fetch_fails(monkeypatch, "timeout")
        expected = "failed"
    else:
        monkeypatch.setattr(job, "fetch_image", lambda *_, **__: SimpleNamespace(data=b"image"))
        monkeypatch.setattr(job, "read_images", lambda *_, **__: "공지")
        expected = "processed"
    assert job.run_one(store, "test", NOW + timedelta(days=2)) == expected
    store.image["last_attempt_at"] = store.marked[-1][2].isoformat()
    _fetch_fails(monkeypatch, "http-404")
    assert job.run_one(store, "test", NOW + timedelta(days=4)) == "failed"
    assert store.image is not None


@pytest.mark.parametrize("previous", [None, "invalid", "2026-11-01T00:00:00", NOW.isoformat()])
def test_ordinary_or_invalid_timestamp_is_not_failure_evidence(previous):
    assert not job.confirmed_fetch_failure(previous, NOW, "http-404")


def test_suspect_marker_round_trip_uses_existing_timestamp_and_keeps_cache(monkeypatch):
    row = MemoryStore().image
    row.update(status="ready", content_sha256="old", engine_version="legacy")
    requests = []

    def respond(request):
        requests.append(request)
        if request.method == "PATCH":
            row.update(json.loads(request.content))
        else:
            # 조건은 (시도 없음, 읽지 못한 그림 24시간, 모든 그림 7일) 순서다.
            soon, weekly = re.findall(r"last_attempt_at\.lt\.([^,)]+)", request.url.params["or"])
            cutoff = datetime.fromisoformat(weekly if row["status"] == "ready" else soon)
            last = row.get("last_attempt_at")
            due = last is None or datetime.fromisoformat(last) < cutoff
            return httpx.Response(200, json=[dict(row)] if due else [])
        return httpx.Response(204)

    store = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(respond)
    monkeypatch.setattr(store, "current_image", lambda *_args: True)
    _fetch_fails(monkeypatch, "http-404")
    try:
        # Even an ordinary attempt whose microseconds match a marker must be
        # normalized. Its old timestamp must not count as historical evidence.
        now = NOW.replace(microsecond=job.FETCH_FAILURE_MARKERS["http-404"])
        assert job.run_one(store, "test", now, discover=False) == "failed"
        assert json.loads(requests[1].content) == {"last_attempt_at": NOW.isoformat()}
        checkpoint = datetime.fromisoformat(row["last_attempt_at"])
        assert checkpoint > now
        week = job.READY_RECHECK_EXTRA
        assert store.candidate(checkpoint + week - timedelta(microseconds=1)) is None
        assert store.candidate(checkpoint + week + timedelta(microseconds=1)) is not None
        assert row["status"] == "ready" and row["content_sha256"] == "old"
        assert job.run_one(store, "test", NOW + timedelta(days=8), discover=False) == "skipped"
        assert row["last_attempt_at"] == job.PERMANENT_ATTEMPT.isoformat()
        assert row["engine_version"] == "legacy" and row["content_sha256"] == "old"
        assert store.candidate(NOW + timedelta(days=10)) is None
    finally:
        store.close()


def test_images_already_read_are_rechecked_weekly_while_unread_ones_stay_daily():
    asked = []
    store = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(
        lambda request: asked.append(request) or httpx.Response(200, json=[]))
    try:
        store.candidate(NOW)
    finally:
        store.close()
    week = (NOW - timedelta(days=6)).isoformat()
    assert asked[-1].url.params["or"] == (
        f"(last_attempt_at.is.null,and(status.neq.ready,last_attempt_at.lt.{NOW.isoformat()}),"
        f"last_attempt_at.lt.{week})")


def test_encoded_response_is_a_separate_permanent_skip(monkeypatch, capsys):
    store = MemoryStore()
    _fetch_fails(monkeypatch, "content-encoding")
    assert job.run_one(store, "test", NOW) == "skipped"
    assert store.image is None
    assert "fetch content-encoding" in capsys.readouterr().out


@pytest.mark.parametrize("kind", ["timeout", "http-503", "network"])
def test_transient_fetch_failures_are_retried_and_logged(monkeypatch, capsys, kind):
    store = MemoryStore()
    _fetch_fails(monkeypatch, kind)
    assert job.run_one(store, "test", NOW) == "failed"
    assert store.image is not None
    out = capsys.readouterr().out
    assert f"reason={kind}" in out and "http" not in out.replace(f"reason={kind}", "")


@pytest.mark.parametrize("rest,skipped", [
    ([], False),
    ([{"blocked_until": None}], False),
    ([{"blocked_until": "2000-01-01T00:00:00+00:00"}], False),
    ([{"blocked_until": "2999-01-01T00:00:00+00:00"}], True),
    (500, True),
])
def test_linkareer_images_wait_while_the_collector_rests(rest, skipped):
    reads = []

    def respond(request):
        if request.url.path.endswith("platform_source_rest"):
            reads.append(request.url.path)
            return httpx.Response(500) if rest == 500 else httpx.Response(200, json=rest)
        other = "not.like.linkareer-intern" in request.url.params.get("and", "")
        source = "cse-notice" if other else "linkareer-intern"
        return httpx.Response(200, json=[{"notice_id": f"{source}/1", "image_url": "u"}])

    store = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    store.client._transport = httpx.MockTransport(respond)
    cutoff = datetime(2026, 1, 1, tzinfo=UTC)
    expected = "cse-notice/1" if skipped else "linkareer-intern/1"
    assert [store.candidate(cutoff)["notice_id"] for _ in range(2)] == [expected] * 2
    assert len(reads) == 1
