import gzip
import logging

import httpx
import pytest

from skku_notice import fetch
from skku_notice.fetch import UnsafeURL
from skku_notice.ocr_collection import allowed_image_url
from skku_notice.push_collection import safe_notice_url


@pytest.mark.parametrize("origin", [
    "http://aibootcamp-skku.co.kr",
    "https://aibootcamp-skku.co.kr.evil.com",
    "https://user@aibootcamp-skku.co.kr",
    "https://aibootcamp-skku.co.kr@evil.com",
    "https://aibootcamp-skku.co.kr:443",
    "https://aibootcamp-skku.co.kr:8443",
])
def test_aibootcamp_rejects_unsafe_authorities(monkeypatch, origin):
    article = f"{origin}/news/45"
    image = f"{origin}/data/file/news/post.png"
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: pytest.fail("DNS queried"))
    with pytest.raises(UnsafeURL):
        fetch.fetch_list(f"{origin}/news", "agent", 10, strict=True)
    with pytest.raises(UnsafeURL):
        fetch.fetch_detail(article, "agent", 10)
    assert fetch.fetch_image(image, "agent") is None
    assert not allowed_image_url(image, shared=False)
    assert not safe_notice_url(article)


def test_aibootcamp_fetch_ocr_and_push_use_separate_path_rules(monkeypatch):
    origin = "https://aibootcamp-skku.co.kr"
    article = f"{origin}/news/45"
    image = f"{origin}/data/file/news/post.png"
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    fetch._validate_notice_url(f"{origin}/news?page=2", list_page=True)
    fetch._validate_notice_url(article)
    fetch._validate_notice_url(image, https_only=True)
    assert allowed_image_url(image, shared=False)
    assert not allowed_image_url(image, shared=True)
    assert safe_notice_url(article)
    for url in (f"{article}?page=2", f"{origin}/news/abc", image, f"{origin}/bbs/download.php"):
        with pytest.raises(UnsafeURL):
            fetch._validate_notice_url(url)
        assert not safe_notice_url(url)
    assert not allowed_image_url(f"{origin}/data/other/post.png", shared=False)
    assert not allowed_image_url(article, shared=False)


def test_aibootcamp_list_does_not_follow_redirects(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.com/"})

    transport = httpx.MockTransport(respond)
    original_client = httpx.Client
    monkeypatch.setattr(
        fetch.httpx, "Client", lambda **kwargs: original_client(transport=transport, **kwargs)
    )
    url = "https://aibootcamp-skku.co.kr/news"
    with pytest.raises(fetch.FetchError, match="HTTP 302"):
        fetch.fetch_list(url, "agent", 10, strict=True)
    assert requests == [url]


def test_tollgate_list_is_checked_and_does_not_follow_redirects(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.com/"})

    transport = httpx.MockTransport(respond)
    original_client = httpx.Client
    monkeypatch.setattr(
        fetch.httpx, "Client", lambda **kwargs: original_client(transport=transport, **kwargs)
    )
    url = "https://tollgate.skku.edu/main/board/notice/index.do"
    with pytest.raises(fetch.FetchError, match="HTTP 302"):
        fetch.fetch_list(url, "agent", 10, strict=True)
    assert requests == [url]
    for unsafe in ("http://tollgate.skku.edu/main/board/notice/index.do",
                   "https://tollgate.skku.edu/main/board/qna/index.do",
                   "https://tollgate.skku.edu.evil.com/main/board/notice/index.do"):
        with pytest.raises(UnsafeURL):
            fetch.fetch_list(unsafe, "agent", 10, strict=True)
    assert requests == [url]


def test_tollgate_images_are_only_its_download_files():
    good = "https://tollgate.skku.edu/download.do?fileSn=98bd0b3b4bc1eaa98ec94198254b82bc"
    assert allowed_image_url(good, shared=False)
    assert not allowed_image_url(good, shared=True)
    for bad in ("https://tollgate.skku.edu/main/board/notice/index.do",
                "https://tollgate.skku.edu/download.do?fileSn=../x",
                "https://tollgate.skku.edu/download.do?fileSn=98bd0b3b4bc1eaa98ec94198254b82bc&x=1",
                "https://tollgate.skku.edu:443/download.do?fileSn=98bd0b3b4bc1eaa98ec94198254b82bc"):
        assert not allowed_image_url(bad, shared=False)


@pytest.mark.parametrize("url", [
    "file:///etc/passwd",
    "ftp://cse.skku.edu/image.png",
    "https://cse.skku.edu.evil.example/image.png?token=secret",
    "https://evil.example/image.png?token=secret",
    "http://127.0.0.1/image.png",
    "https://user:pass@cse.skku.edu/image.png",
])
def test_untrusted_urls_are_rejected_before_request(monkeypatch, caplog, url) -> None:
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    monkeypatch.setattr(fetch.httpx, "get", lambda *args, **kwargs: pytest.fail("request sent"))
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kwargs: pytest.fail("request sent"))
    with caplog.at_level(logging.WARNING):
        with pytest.raises(UnsafeURL):
            fetch.fetch_detail(url, "agent", 10)
        assert fetch.fetch_image(url, "agent") is None
    assert len(caplog.records) == 2
    assert all("secret" not in record.message and "?" not in record.message
               for record in caplog.records)


@pytest.mark.parametrize("address", [
    "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "192.0.2.1", "224.0.0.1", "240.0.0.1",
    "::1", "fc00::1", "fe80::1", "ff02::1",
])
def test_nonpublic_dns_addresses_are_rejected(monkeypatch, address) -> None:
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8", address})
    monkeypatch.setattr(fetch.httpx, "get", lambda *args, **kwargs: pytest.fail("request sent"))
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kwargs: pytest.fail("request sent"))
    with pytest.raises(UnsafeURL):
        fetch.fetch_detail("https://cse.skku.edu/view?secret=hidden", "agent", 10)
    assert fetch.fetch_image("https://cse.skku.edu/image?secret=hidden", "agent") is None


def test_dns_failure_is_rejected(monkeypatch) -> None:
    def fail(host):
        raise OSError("DNS unavailable")

    monkeypatch.setattr(fetch, "_resolve_addresses", fail)
    with pytest.raises(UnsafeURL):
        fetch.fetch_detail("https://cse.skku.edu/view", "agent", 10)


def test_detail_and_image_do_not_follow_redirects(monkeypatch) -> None:
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    requests = []

    def respond(request):
        requests.append(request.url)
        return httpx.Response(302, headers={"Location": "http://169.254.169.254/latest/meta-data/"})

    transport = httpx.MockTransport(respond)
    original_client = httpx.Client
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kwargs: original_client(
        transport=transport, **kwargs
    ))

    def get(url, **kwargs):
        with original_client(transport=transport, follow_redirects=kwargs["follow_redirects"]) as client:
            return client.get(url)

    monkeypatch.setattr(fetch.httpx, "get", get)
    with pytest.raises(fetch.FetchError):
        fetch.fetch_detail("https://cse.skku.edu/view", "agent", 10)
    assert fetch.fetch_image("https://cse.skku.edu/image", "agent") is None
    assert len(requests) == 2
    assert all(request.host == "cse.skku.edu" for request in requests)


def test_configured_host_and_skku_subdomain_are_allowed(monkeypatch) -> None:
    monkeypatch.setattr(fetch, "_source_hosts", lambda: {"board.example.org"})
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    for url in ("https://board.example.org/view", "http://new.skku.edu/view"):
        fetch._validate_notice_url(url)


def _mock_image_client(monkeypatch, response_factory):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    transport = httpx.MockTransport(response_factory)
    original_client = httpx.Client
    monkeypatch.setattr(
        fetch.httpx, "Client", lambda **kwargs: original_client(transport=transport, **kwargs))


PORTAL_URL = "https://portal.skku.edu/support/fileupload/downloadFile.do?fileId=abc"


def test_portal_download_image_is_accepted_by_magic_bytes(monkeypatch) -> None:
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 32
    _mock_image_client(monkeypatch, lambda request: httpx.Response(
        200, content=png, headers={"Content-Type": "application/x-msdownload;charset=UTF-8"}))
    failure: list[str] = []
    image = fetch.fetch_image(PORTAL_URL, "agent", failure=failure)
    assert image is not None and image.mime_type == "image/png" and not failure


def test_portal_download_html_is_not_an_image(monkeypatch) -> None:
    _mock_image_client(monkeypatch, lambda request: httpx.Response(
        200, content=b"<html>login</html>", headers={"Content-Type": "application/x-msdownload"}))
    failure: list[str] = []
    assert fetch.fetch_image(PORTAL_URL, "agent", failure=failure) is None
    assert failure == ["not-image"]


def test_non_image_type_on_other_paths_is_still_rejected(monkeypatch) -> None:
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 32
    _mock_image_client(monkeypatch, lambda request: httpx.Response(
        200, content=png, headers={"Content-Type": "application/x-msdownload"}))
    failure: list[str] = []
    assert fetch.fetch_image("https://portal.skku.edu/other/file.do?x=1", "agent", failure=failure) is None
    assert failure == ["not-image"]


@pytest.mark.parametrize(("status", "kind"), [(404, "http-404"), (503, "http-503")])
def test_image_http_failure_kind(monkeypatch, status, kind) -> None:
    _mock_image_client(monkeypatch, lambda request: httpx.Response(status))
    failure: list[str] = []
    assert fetch.fetch_image(PORTAL_URL, "agent", failure=failure) is None
    assert failure == [kind]


def test_image_timeout_kind(monkeypatch) -> None:
    def boom(request):
        raise httpx.ReadTimeout("slow")

    _mock_image_client(monkeypatch, boom)
    failure: list[str] = []
    assert fetch.fetch_image(PORTAL_URL, "agent", failure=failure) is None
    assert failure == ["timeout"]


def test_image_request_asks_for_identity_encoding(monkeypatch):
    def respond(request):
        assert request.headers["Accept-Encoding"] == "identity"
        return httpx.Response(200, content=b"png", headers={"Content-Type": "image/png"})

    _mock_image_client(monkeypatch, respond)
    assert fetch.fetch_image(PORTAL_URL, "agent") is not None


@pytest.mark.parametrize("encoding", ["gzip", "deflate", "br", "zstd", "gzip, identity", "unknown"])
def test_encoded_image_is_rejected_without_reading_body(monkeypatch, encoding):
    # A real gzip stream expands from ~16KiB to 16MiB in one iter_bytes() call.
    payload = gzip.compress(b"x" * (16 * 1024 * 1024))
    reads = []

    class Stream(httpx.SyncByteStream):
        def __iter__(self):
            reads.append(True)
            yield payload

    _mock_image_client(monkeypatch, lambda request: httpx.Response(
        200, stream=Stream(), headers={"Content-Type": "image/png", "Content-Encoding": encoding}))
    failure = []
    assert fetch.fetch_image(PORTAL_URL, "agent", failure=failure) is None
    assert failure == ["content-encoding"]
    assert not reads


@pytest.mark.parametrize("encoding", [None, "identity", " IDENTITY "])
def test_unencoded_image_still_loads(monkeypatch, encoding):
    headers = {"Content-Type": "image/png"}
    if encoding is not None:
        headers["Content-Encoding"] = encoding
    _mock_image_client(monkeypatch, lambda request: httpx.Response(
        200, stream=httpx.ByteStream(b"png"), headers=headers))
    assert fetch.fetch_image(PORTAL_URL, "agent").data == b"png"


STARTUP_ORIGIN = "https://skkustartup.kr"
STARTUP_IMAGE_HOST = "skkustartup-s3.s3.ap-northeast-2.amazonaws.com"
STARTUP_POSTER = f"https://{STARTUP_IMAGE_HOST}/files/attach/images/19256/post.png"


@pytest.mark.parametrize("url", [
    f"{STARTUP_ORIGIN}/notice_s/55518?",
    f"{STARTUP_ORIGIN}/notice_s/55518\n",
    f"{STARTUP_ORIGIN}/notice_s/55518#top",
    f"{STARTUP_ORIGIN}/index.php?mid=notice_s&page=2",
    "https://skkustartup.kr.evil.skku.edu/notice_s/55518",
    "https://user@skkustartup.kr/notice_s/55518",
    "https://skkustartup.kr:443/notice_s/55518",
    "http://skkustartup.kr/notice_s/55518",
    STARTUP_POSTER,
])
def test_startup_rejects_invalid_detail_urls_before_dns(monkeypatch, url):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: pytest.fail("DNS queried"))
    with pytest.raises(UnsafeURL):
        fetch.fetch_detail(url, "agent", 10)
    assert not safe_notice_url(url)


def test_startup_validates_details_and_allows_s3_only_for_board_images(monkeypatch):
    article = f"{STARTUP_ORIGIN}/notice_s/55518"
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    fetch._validate_notice_url(article)
    assert safe_notice_url(article)
    assert allowed_image_url(STARTUP_POSTER, shared=False)
    assert not allowed_image_url(STARTUP_POSTER, shared=True)
    _mock_image_client(monkeypatch, lambda request: httpx.Response(
        200, content=b"png", headers={"Content-Type": "image/png"}))
    assert fetch.fetch_image(STARTUP_POSTER, "agent").data == b"png"
    for bad in (article, STARTUP_POSTER.replace("/attach/", "/archive/"),
                STARTUP_POSTER.replace("/images/", "/%2e%2e/"),
                STARTUP_POSTER.replace(".com/", ".com.evil.skku.edu/"),
                STARTUP_POSTER.replace(".com/", ".com:443/"),
                STARTUP_POSTER.replace("https:", "http:"), STARTUP_POSTER + "?x=1"):
        assert not allowed_image_url(bad, shared=False)
        fail = []
        assert fetch.fetch_image(bad, "agent", allow_external=True, failure=fail) is None
        assert fail == ["unsafe-url"]


def test_startup_list_validates_pagination_and_does_not_follow_redirects(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.example/"})

    transport = httpx.MockTransport(respond)
    client = httpx.Client
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kwargs: client(transport=transport, **kwargs))
    for valid in (f"{STARTUP_ORIGIN}/notice_s", f"{STARTUP_ORIGIN}/index.php?mid=notice_s&page=2"):
        with pytest.raises(fetch.FetchError, match="HTTP 302"):
            fetch.fetch_list(valid, "agent", 10)
    assert len(requests) == 2
    for invalid in (f"{STARTUP_ORIGIN}/index.php?mid=other&page=2",
                    f"{STARTUP_ORIGIN}/notice_s/55518", f"{STARTUP_ORIGIN}/notice_s?",
                    "https://skkustartup.kr.evil.example/notice_s"):
        with pytest.raises(UnsafeURL):
            fetch.fetch_list(invalid, "agent", 10)
    assert len(requests) == 2
