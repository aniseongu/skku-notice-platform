"""로그인 그림은 기존 학교 쿠키만 쓰며, 그림 요청으로 재로그인하지 않는다."""

import logging
import traceback
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import httpx
import pytest

from skku_notice import fetch, skku_login
from skku_notice import ocr_collection as job

PNG = b"\x89PNG\r\n\x1a\n" + b"picture"
SECRETS = ("fake-session-cookie", "fake-sso-token", "fake-school-user")


@pytest.fixture
def image_session(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    monkeypatch.setattr(skku_login, "_login_attempted", {"sce.skku.edu", "semi.skku.edu"})
    requests = []
    responses = []

    def handler(request):
        requests.append(request)
        assert request.url.host in {"sce.skku.edu", "semi.skku.edu", "login.skku.edu"}
        assert request.method == "GET"  # 그림 요청은 loginAction을 호출하지 않는다.
        return responses.pop(0)

    session = skku_login.Session(transport=httpx.MockTransport(handler))
    original_client = httpx.Client
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kwargs: original_client(
        transport=httpx.MockTransport(handler), **kwargs))
    for name, value in zip(("SITE", "pToken", "loginUserID"), SECRETS, strict=True):
        session._client.cookies.set(name, value, domain=".skku.edu", path="/")
    monkeypatch.setattr(skku_login, "shared_session", lambda: session)
    monkeypatch.setattr(session, "_login", lambda *args: pytest.fail("image triggered login"))
    try:
        yield session, requests, responses
    finally:
        session.close()


@pytest.mark.parametrize("host", ["sce.skku.edu", "semi.skku.edu"])
def test_auth_host_image_uses_existing_session(image_session, host, caplog):
    _, requests, responses = image_session
    responses.append(httpx.Response(200, content=PNG, headers={"Content-Type": "image/png"}))
    url = f"https://{host}/_attach/image.png"
    assert job.allowed_image_url(url, shared=False)
    failure = []
    with caplog.at_level(logging.DEBUG):
        image = fetch.fetch_image(url, "test", failure=failure)
    assert image == fetch.ImageData(PNG, "image/png")
    assert failure == []
    assert len(requests) == 1
    assert requests[0].headers["Accept-Encoding"] == "identity"
    assert all(value in requests[0].headers["cookie"] for value in SECRETS)
    assert all(value not in repr(image) + repr(failure) + caplog.text for value in SECRETS)


@pytest.mark.parametrize("redirect", [False, True])
def test_login_html_is_confirmed_permanent_without_relogin(image_session, redirect, capsys, caplog):
    _, requests, responses = image_session
    url = "https://sce.skku.edu/_attach/image.png"
    candidate = {"notice_id": "sce-notice/1", "image_url": url, "status": "pending"}
    marked = []
    skipped = []
    store = SimpleNamespace(
        candidate=lambda cutoff: candidate,
        current_image=lambda *args: True,
        start_attempt=lambda *args: None,
        mark=lambda *args, **kwargs: marked.append(args),
        skip_permanently=lambda *args, **kwargs: skipped.append(args),
    )
    now = datetime(2026, 12, 14, tzinfo=UTC)
    for day in (0, 1):
        if redirect:
            responses.append(httpx.Response(302, headers={"Location": "https://login.skku.edu/"}))
        responses.append(httpx.Response(200, text='<input name="userpwd">' + " ".join(SECRETS)))
        result = job.run_one(store, "test", now + timedelta(days=day, seconds=2 * day), discover=False)
        if day == 0:
            assert result == "failed"
            assert not skipped
            candidate["last_attempt_at"] = marked[0][2].isoformat()
        else:
            assert result == "skipped"
            assert skipped == [("sce-notice/1", url)]
    assert len(requests) == (4 if redirect else 2)
    output = capsys.readouterr().out + caplog.text + repr(marked) + repr(skipped)
    assert "fetch not-image confirmed after 24h" in output
    assert all(value not in output for value in SECRETS)


@pytest.mark.parametrize("host", ["ice.skku.edu", "portal.skku.edu", "media-cdn.linkareer.com"])
def test_public_image_never_uses_login_session(monkeypatch, host):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    monkeypatch.setattr(skku_login, "shared_session", lambda: pytest.fail("public image used SSO"))
    requests = []

    def handler(request):
        requests.append(request)
        assert "cookie" not in request.headers
        return httpx.Response(200, content=PNG, headers={"Content-Type": "image/png"})

    original_client = httpx.Client
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kwargs: original_client(
        transport=httpx.MockTransport(handler), **kwargs))
    assert fetch.fetch_image(f"https://{host}/image.png", "test", allow_external=True).data == PNG
    assert len(requests) == 1


@pytest.mark.parametrize("kind", ["timeout", "network", "http-403"])
def test_image_failure_never_exposes_session_secrets(image_session, monkeypatch, kind, caplog):
    session, _, responses = image_session
    if kind == "http-403":
        responses.append(httpx.Response(403, text=" ".join(SECRETS)))
    else:
        def fail(request, **kwargs):
            error = httpx.ReadTimeout if kind == "timeout" else httpx.ConnectError
            raise error(" ".join(SECRETS), request=request)

        monkeypatch.setattr(session._client, "send", fail)
    failures = []
    assert fetch.fetch_image("https://sce.skku.edu/image.png", "test", failure=failures) is None
    assert failures == [kind]
    assert all(value not in repr(failures) + caplog.text for value in SECRETS)
    if kind != "http-403":
        error_type = httpx.TimeoutException if kind == "timeout" else fetch.FetchError
        with pytest.raises(error_type) as info:
            session.get_bytes("https://sce.skku.edu/image.png")
        formatted = "".join(traceback.format_exception(info.value))
        assert all(value not in formatted for value in SECRETS)


@pytest.mark.parametrize(("headers", "chunks", "kind", "read"), [
    ({"Content-Type": "image/png", "Content-Length": "17"}, [PNG], "too-large", False),
    ({"Content-Type": "image/png"}, [PNG, b"0123456789"], "too-large", True),
    ({"Content-Type": "image/png", "Content-Encoding": "gzip"}, [b"bomb"], "content-encoding", False),
    ({"Content-Type": "text/html"}, [b"<form>"], "not-image", False),
])
def test_session_image_checks_before_reading_and_closes_stream(
    image_session, monkeypatch, headers, chunks, kind, read,
):
    _, _, responses = image_session
    monkeypatch.setattr(fetch, "MAX_IMAGE_BYTES", 16)
    reads, closed = [], []

    class Stream(httpx.SyncByteStream):
        def __iter__(self):
            for chunk in chunks:
                reads.append(True)
                yield chunk

        def close(self):
            closed.append(True)

    responses.append(httpx.Response(200, headers=headers, stream=Stream()))
    failure = []
    assert fetch.fetch_image("https://sce.skku.edu/image.png", "test", failure=failure) is None
    assert failure == [kind]
    assert bool(reads) is read
    assert closed == [True]


@pytest.mark.parametrize("content_length", [False, True])
def test_session_image_raise_too_large(image_session, monkeypatch, content_length):
    _, _, responses = image_session
    monkeypatch.setattr(fetch, "MAX_IMAGE_BYTES", 4)
    headers = {"Content-Type": "image/png"}
    if content_length:
        headers["Content-Length"] = "5"
    response = httpx.Response(200, headers=headers, stream=httpx.ByteStream(PNG))
    responses.append(response)
    with pytest.raises(fetch.ImageTooLarge, match="content-length" if content_length else "body"):
        fetch.fetch_image("https://sce.skku.edu/image.png", "test", raise_too_large=True)
    assert response.is_closed


@pytest.mark.parametrize("payload", [PNG, b"<html>login</html>"])
def test_session_portal_download_reuses_magic_byte_check(image_session, payload):
    _, _, responses = image_session
    responses.append(httpx.Response(200, content=payload, headers={
        "Content-Type": "application/x-msdownload;charset=UTF-8"}))
    failure = []
    image = fetch.fetch_image(
        "https://sce.skku.edu/support/fileupload/downloadFile.do?fileId=abc", "test", failure=failure)
    if payload == PNG:
        assert image == fetch.ImageData(PNG, "image/png")
        assert not failure
    else:
        assert image is None and failure == ["not-image"]


def test_session_follows_validated_school_redirect(image_session):
    _, requests, responses = image_session
    redirect = httpx.Response(302, headers={"Location": "https://semi.skku.edu/image.png"})
    responses.extend([redirect, httpx.Response(200, content=PNG, headers={"Content-Type": "image/png"})])
    assert fetch.fetch_image("https://sce.skku.edu/image.png", "test").data == PNG
    assert [request.url.host for request in requests] == ["sce.skku.edu", "semi.skku.edu"]
    assert redirect.is_closed

