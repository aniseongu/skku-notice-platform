import hashlib
import json

import httpx
import pytest

from skku_notice import login_media as lm
from skku_notice import skku_login
from skku_notice.fetch import FetchError
from skku_notice.scheduled_collection import NoticeStore

PDF = b"%PDF-1.7\nexample"
PNG = b"\x89PNG\r\n\x1a\nexample"
HOST = "sce.skku.edu"
URL = f"https://{HOST}/download"
SOURCES = [{"id": "sce-notice", "auth": "skku-login", "url": f"https://{HOST}/notice"}]


@pytest.fixture(autouse=True)
def school_boundary(monkeypatch, tmp_path):
    # Keep scheme, host, public-IP and credential checks, but never perform DNS/network I/O.
    monkeypatch.setattr("skku_notice.fetch._resolve_addresses", lambda _: {"8.8.8.8"})
    monkeypatch.setattr(skku_login, "STATE_PATH", tmp_path / "login-state.json")
    monkeypatch.setenv("SKKU_ID", "test-user")
    monkeypatch.setenv("SKKU_PW", "test-password")
    skku_login.reset()
    yield
    skku_login.reset()


class Backend:
    def __init__(self):
        self.calls = []
        self.objects = {}
        self.rows = []
        self.notices = []
        self.fail_row = False
        self.fail_upload = False
        self.fail_list = False

    def handle(self, request):
        self.calls.append(request)
        path = request.url.path
        if path == "/storage/v1/object/list/login-board-media":
            if self.fail_list:
                return httpx.Response(500)
            return httpx.Response(200, json=[{"name": name, "metadata": {"size": size}}
                                            for name, size in self.objects.items()])
        if path.startswith("/storage/v1/object/login-board-media/"):
            if self.fail_upload:
                return httpx.Response(500)
            assert request.method == "POST" and request.headers["x-upsert"] == "false"
            name = path.rsplit("/", 1)[-1]
            if name in self.objects:
                return httpx.Response(409)
            self.objects[name] = len(request.content)
            return httpx.Response(200, json={"Key": name})
        if path == "/rest/v1/platform_notice_media":
            if request.method == "GET":
                ids = request.url.params["notice_id"].removeprefix("in.(").removesuffix(")").split(",")
                return httpx.Response(200, json=[r for r in self.rows if f'"{r["notice_id"]}"' in ids])
            if self.fail_row:
                return httpx.Response(500)
            row = json.loads(request.content)
            assert request.url.params["on_conflict"] == "notice_id,source_url"
            self.rows.append(row)
            return httpx.Response(201)
        if path == "/rest/v1/platform_notices":
            return httpx.Response(200, json=self.notices)
        raise AssertionError(f"unexpected fake endpoint: {path}")

    def store(self):
        store = NoticeStore("https://example.supabase.co", "sb_secret_fake")
        store.client.close()
        store.client = httpx.Client(base_url="https://example.supabase.co/rest/v1/",
                                    transport=httpx.MockTransport(self.handle))
        return store


def mirror(backend, handler=None):
    session = skku_login.Session(transport=httpx.MockTransport(handler or (
        lambda _: httpx.Response(200, content=PDF, headers={"content-type": "application/octet-stream"}))))
    return lm.Mirror(backend.store(), {HOST}, session)


def notice(files=None, images=None, notice_id="sce-notice/1"):
    return {"id": notice_id, "attachments": files or [], "images": images or []}


def file(name="a.pdf", url=URL):
    return {"name": name, "url": url, "type": "PDF", "size": "1KB"}


def test_uploads_hash_path_and_records_file_with_sanitized_name():
    backend = Backend()
    worker = mirror(backend)
    worker.process_page([notice([file("../../bad\x00name.pdf")])])
    assert backend.rows == [{"notice_id": "sce-notice/1", "source_url": URL,
                             "storage_path": hashlib.sha256(PDF).hexdigest()[:32] + ".pdf",
                             "kind": "file", "file_name": "badname.pdf", "mime": "application/pdf",
                             "size_bytes": len(PDF)}]
    worker.process_page([notice([file()])])
    assert len(backend.rows) == 1
    assert len([r for r in backend.calls if r.url.path.startswith("/storage/v1/object/login")]) == 1


def test_images_use_session_get_bytes_and_deduplicate_content(monkeypatch):
    backend = Backend()
    worker = mirror(backend, lambda _: httpx.Response(
        200, content=PNG, headers={"content-type": "image/png"}))
    original = skku_login.Session.get_bytes
    calls = []

    def tracked(self, url):
        calls.append(url)
        return original(self, url)

    monkeypatch.setattr(skku_login.Session, "get_bytes", tracked)
    worker.process_page([notice(images=[URL, URL + "2"])])
    assert calls == [URL, URL + "2"]
    assert len(backend.objects) == 1 and len(backend.rows) == 2
    assert all(r["kind"] == "image" and r["mime"] == "image/png" for r in backend.rows)


@pytest.mark.parametrize("kind", ["image", "file"])
def test_stream_without_length_stops_at_ten_mib_and_closes(kind):
    class Stream(httpx.SyncByteStream):
        read = 0
        closed = False

        def __iter__(self):
            for _ in range(15):
                self.read += 1
                yield b"x" * (1024 * 1024)

        def close(self):
            self.closed = True

    stream = Stream()
    backend = Backend()
    worker = mirror(backend, lambda _: httpx.Response(
        200, stream=stream, headers={"content-type": "image/png" if kind == "image" else "application/pdf"}))
    worker.process_page([notice([file()] if kind == "file" else [], [URL] if kind == "image" else [])])
    assert stream.read == 11 and stream.closed
    assert not backend.objects and not backend.rows


@pytest.mark.parametrize("status", [400, 409])
def test_upload_race_duplicate_is_reused_only_if_inventory_confirms_object(status):
    backend = Backend()
    store = backend.store()
    handle = backend.handle

    def concurrent(request):
        if request.url.path.startswith("/storage/v1/object/login-board-media/"):
            backend.objects[request.url.path.rsplit("/", 1)[-1]] = len(request.content)
            return httpx.Response(status, json={"statusCode": "409"})
        return handle(request)

    store.client.close()
    store.client = httpx.Client(base_url="https://example.supabase.co/rest/v1/",
                               transport=httpx.MockTransport(concurrent))
    session = skku_login.Session(transport=httpx.MockTransport(lambda _: httpx.Response(200, content=PDF)))
    lm.Mirror(store, {HOST}, session).process_page([notice([file()])])
    assert len(backend.rows) == 1 and len(backend.objects) == 1


@pytest.mark.parametrize("url", ["https://www.skku.edu/a", "https://evil.example/a",
                                    "http://sce.skku.edu/a", "https://sce.skku.edu:444/a",
                                    "https://user:password@sce.skku.edu/a", "https://sce.skku.edu/a\x00"])
def test_unsafe_target_never_downloaded(url):
    backend = Backend()

    def forbidden(_):
        pytest.fail("unsafe school request")

    mirror(backend, forbidden).process_page([notice([file(url=url)])])
    assert backend.rows == []


def test_private_school_dns_is_rejected(monkeypatch):
    backend = Backend()
    monkeypatch.setattr("skku_notice.fetch._resolve_addresses", lambda _: {"127.0.0.1"})
    mirror(backend, lambda _: pytest.fail("private IP request")).process_page([notice([file()])])
    assert backend.rows == []


@pytest.mark.parametrize("target", ["https://evil.example/file", "https://www.skku.edu/file",
                                       "http://sce.skku.edu/file"])
@pytest.mark.parametrize("kind", ["image", "file"])
def test_redirect_boundary_checks_each_hop(target, kind):
    calls = []

    def school(request):
        calls.append(str(request.url))
        return httpx.Response(302, headers={"location": target})

    backend = Backend()
    worker = mirror(backend, school)
    worker.process_page([notice([file()] if kind == "file" else [], [URL] if kind == "image" else [])])
    assert calls == [URL]
    assert not backend.rows


@pytest.mark.parametrize(("body", "headers"), [
    (b"<html>school login</html>", {"content-type": "text/html"}),
    (b"<html>school login</html>", {"content-type": "application/octet-stream"}),
    (PDF, {"content-encoding": "gzip"}),
    (PDF, {"content-length": str(lm.MAX_BYTES + 1)}),
    (b"%PDF-" + b"x" * lm.MAX_BYTES, {}),
    (b"", {}),
])
def test_bad_file_payloads_are_not_uploaded(body, headers):
    backend = Backend()
    worker = mirror(backend, lambda _: httpx.Response(200, content=body, headers=headers))
    worker.process_page([notice([file()])])
    assert not backend.rows and not backend.objects


@pytest.mark.parametrize("name", ["a.exe", "a.html", "a.svg", "a.js", "a.docm", "a"])
def test_disallowed_extension_never_downloaded(name):
    backend = Backend()
    worker = mirror(backend, lambda _: pytest.fail("disallowed extension request"))
    worker.process_page([notice([file(name)])])
    assert not backend.rows


def test_svg_or_spoofed_image_is_not_uploaded():
    backend = Backend()
    worker = mirror(backend, lambda _: httpx.Response(
        200, content=b"<svg/>", headers={"content-type": "image/svg+xml"}))
    worker.process_page([notice(images=[URL])])
    assert not backend.rows


def test_run_budget_includes_failed_downloads_and_is_shared_between_notices():
    backend = Backend()
    calls = []

    def school(request):
        calls.append(request)
        return httpx.Response(500)

    worker = mirror(backend, school)
    worker.process_page([notice([file(url=URL + str(n)) for n in range(15)])])
    worker.process_page([notice([file(url=URL + str(n)) for n in range(15, 30)], notice_id="sce-notice/2")])
    assert len(calls) == 20 and worker.left == 0


def test_bucket_cap_counts_orphans_and_next_file_bytes(caplog):
    backend = Backend()
    backend.objects["orphan.pdf"] = lm.MAX_BUCKET_BYTES - len(PDF) + 1
    mirror(backend).process_page([notice([file()])])
    assert not backend.rows and len(backend.objects) == 1
    assert "용량 상한" in caplog.text


def test_bucket_at_cap_skips_school_download():
    backend = Backend()
    backend.objects["orphan.pdf"] = lm.MAX_BUCKET_BYTES
    mirror(backend, lambda _: pytest.fail("full bucket request")).process_page([notice([file()])])
    assert not backend.rows


def test_failed_row_insert_retries_without_uploading_same_object():
    backend = Backend()
    backend.fail_row = True
    mirror(backend).process_page([notice([file()])])
    assert len(backend.objects) == 1 and not backend.rows
    backend.fail_row = False
    mirror(backend).process_page([notice([file()])])
    assert len(backend.rows) == 1
    assert len([r for r in backend.calls if r.url.path.startswith("/storage/v1/object/login")]) == 1


@pytest.mark.parametrize("failure", ["fail_upload", "fail_list"])
def test_storage_failure_is_best_effort_and_no_mapping_is_created(failure):
    backend = Backend()
    setattr(backend, failure, True)
    mirror(backend).process_page([notice([file()])])
    assert not backend.rows


def test_optional_collection_stage_uses_stored_body_and_backoff_is_not_fatal(monkeypatch, caplog):
    backend = Backend()
    backend.notices = [notice([file()])]
    worker = mirror(backend)
    monkeypatch.setattr(skku_login, "shared_session", lambda: worker.session)
    lm.mirror_collected_media(worker.store, SOURCES)
    assert len(backend.rows) == 1
    backend.rows.clear()

    def paused(self, url, extension):
        raise FetchError("school login paused")

    monkeypatch.setattr(lm.MediaSession, "get_file_bytes", paused)
    lm.mirror_collected_media(worker.store, SOURCES)
    assert backend.rows == []
    assert "school login paused" not in caplog.text
    assert "test-password" not in caplog.text and "sb_secret" not in caplog.text


def test_public_boards_do_not_contact_storage():
    lm.mirror_collected_media(object(), [{"id": "other", "url": "https://www.skku.edu"}])


def test_local_store_reaches_storage_on_the_server_gateway():
    store = NoticeStore("http://127.0.0.1:8000", "sb_secret_fake")
    calls = []
    store.client._transport = httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(200, json=[]))
    try:
        assert lm.Mirror(store, {HOST}, skku_login.Session()).inventory() == {}
        assert str(calls[0].url) == "http://127.0.0.1:8000/storage/v1/object/list/login-board-media"
    finally:
        store.close()


def test_refill_uploads_only_missing_files_under_the_same_path():
    backend = Backend()
    name = hashlib.sha256(PDF).hexdigest()[:32] + ".pdf"

    def row(path, url=URL, notice_id="sce-notice/1"):
        return {"notice_id": notice_id, "source_url": url, "storage_path": path, "kind": "file",
                "mime": "application/pdf"}
    backend.rows = [row(name), row(name, f"{URL}?again", "sce-notice/2"),
                    row("a" * 32 + ".pdf", f"{URL}?changed"), row("b" * 32 + ".pdf", "https://evil.example/x"),
                    row("c" * 32 + ".pdf", f"{URL}?kept")]
    backend.objects = {"c" * 32 + ".pdf": 5}
    fetched = []

    def school(request):
        fetched.append(str(request.url))
        return httpx.Response(200, content=PDF, headers={"content-type": "application/pdf"})
    original = backend.handle

    def handle(request):
        if request.url.path == "/rest/v1/platform_notice_media":
            assert request.method == "GET" and request.url.params["bucket"] == "eq.login-board-media"
            return httpx.Response(200, json=backend.rows)
        return original(request)
    backend.handle = handle
    before = list(backend.rows)
    session = skku_login.Session(transport=httpx.MockTransport(school))
    result = lm.refill_missing_media(backend.store(), SOURCES, session)
    assert result == {"missing": 3, "filled": 1, "changed": 1, "failed": 1}
    assert backend.objects[name] == len(PDF) and backend.rows == before
    assert fetched == [URL, f"{URL}?changed"]   # 같은 파일은 한 번만, 남의 주소는 요청하지 않는다.
    assert lm.refill_missing_media(backend.store(), SOURCES, session)["filled"] == 0


def test_login_pause_skips_even_inventory(monkeypatch):
    backend = Backend()
    backend.notices = [notice([file()])]
    monkeypatch.setattr(skku_login, "_backoff_until", lambda: float("inf"))
    lm.mirror_collected_media(backend.store(), SOURCES)
    assert not backend.calls


def test_page_batches_existing_urls_and_preserves_long_extension():
    backend = Backend()
    worker = mirror(backend)
    rows = [notice([file("a" * 210 + ".pdf")], notice_id=f"semi-notice/{n}") for n in range(30)]
    worker.process_page(rows)
    assert len(backend.rows) == 20
    assert all(len(r["file_name"]) == 200 and r["file_name"].endswith(".pdf") for r in backend.rows)
    assert len([r for r in backend.calls if r.method == "GET"]) == 1
    mirror(backend).process_page(rows)
    assert len(backend.rows) == 30 and len(backend.objects) == 1


def test_file_login_and_image_share_school_cookies_only():
    backend = Backend()
    attempts = []

    def school(request):
        assert "apikey" not in request.headers
        if request.url.host == skku_login.LOGIN_HOST:
            if request.url.path == "/loginAction":
                attempts.append(request.method)
                return httpx.Response(200, json={"returnCode": "success", "returnUrl": URL + "/return"})
            return httpx.Response(200, text="<form>")
        if request.url.path.endswith("/return"):
            return httpx.Response(200, headers={"set-cookie": "SITE=ok; Path=/"})
        if "SITE=ok" not in request.headers.get("cookie", ""):
            return httpx.Response(302, headers={"location": "https://login.skku.edu/"})
        if request.url.path.endswith(".png"):
            return httpx.Response(200, content=PNG, headers={"content-type": "image/png"})
        return httpx.Response(200, content=PDF)

    worker = mirror(backend, school)
    worker.process_page([notice([file()]), notice(images=[URL + ".png"], notice_id="sce-notice/2")])
    assert attempts == ["POST"]
    assert [r["kind"] for r in backend.rows] == ["file", "image"]
    assert not any("cookie" in r.headers for r in backend.calls)
    assert not lm._login_paused()


def test_restricted_file_after_login_does_not_pause_other_downloads():
    backend = Backend()
    skku_login._login_attempted.add(HOST)

    def school(request):
        if request.url.host == skku_login.LOGIN_HOST:
            assert request.method == "GET"
            return httpx.Response(200, text="<form>")
        if request.url.path.endswith("/restricted"):
            return httpx.Response(302, headers={"location": "https://login.skku.edu/"})
        return httpx.Response(200, content=PDF)

    worker = mirror(backend, school)
    worker.process_page([notice([file(url=URL + "/restricted"), file()])])
    assert [r["source_url"] for r in backend.rows] == [URL]
    assert not lm._login_paused()
