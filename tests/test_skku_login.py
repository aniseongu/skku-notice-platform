# ruff: noqa: E501
import json
import time

import httpx
import pytest

from skku_notice import skku_login
from skku_notice.fetch import FetchError


def _school(login_ok=True, calls=None):
    calls = calls if calls is not None else []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, str(request.url)))
        url = request.url
        if url.host == "sce.skku.edu" and url.path == "/sce/notice.do":
            if request.headers.get("cookie", "").find("SITE=ok") >= 0:
                return httpx.Response(200, text="<html>목록</html>")
            return httpx.Response(302, headers={"location": "https://login.skku.edu/?retUrl=tok123"})
        if url.host == "login.skku.edu" and url.path == "/" and request.method == "GET":
            return httpx.Response(200, text="<form>", headers={"set-cookie": "JSESSIONID=x; Path=/"})
        if url.host == "login.skku.edu" and url.path == "/loginAction":
            body = json.loads(request.content)
            assert body["userpwd"] == "cHc="  # base64("pw")
            assert body["userid"] == "me"
            if login_ok:
                return httpx.Response(200, json={"returnCode": "success", "returnUrl": "https://sce.skku.edu/sce/ssoReturn.do?k=1", "pToken": "jsontok"},
                                      headers=[("set-cookie", "pToken=realtok; Domain=.skku.edu; Path=/"),
                                               ("set-cookie", "pToken=; Domain=.skku.edu; Path=/")])
            return httpx.Response(200, json={"returnCode": "fail", "ERROR_KEY": "error-0010"})
        if url.host == "sce.skku.edu" and url.path == "/sce/ssoReturn.do":
            assert request.method == "POST" and b"pToken=realtok" in request.content  # 빈 값으로 덮인 쿠키가 아니라 첫 값
            return httpx.Response(302, headers={"location": "https://sce.skku.edu/sce/notice.do", "set-cookie": "SITE=ok; Path=/"})
        return httpx.Response(404)

    return handler, calls


@pytest.fixture(autouse=True)
def _state(tmp_path, monkeypatch):
    monkeypatch.setattr(skku_login, "_validate_notice_url", lambda *a, **k: None)
    monkeypatch.setenv("SKKU_ID", "me")
    monkeypatch.setenv("SKKU_PW", "pw")
    monkeypatch.setattr(skku_login, "STATE_PATH", tmp_path / "state.json")
    skku_login.reset()


def test_login_then_fetch_returns_page():
    handler, calls = _school()
    session = skku_login.Session(transport=httpx.MockTransport(handler))
    assert session.get("https://sce.skku.edu/sce/notice.do") == "<html>목록</html>"
    assert sum(1 for m, u in calls if u.endswith("/loginAction")) == 1


def test_second_fetch_reuses_session_without_new_login():
    handler, calls = _school()
    session = skku_login.Session(transport=httpx.MockTransport(handler))
    session.get("https://sce.skku.edu/sce/notice.do")
    session.get("https://sce.skku.edu/sce/notice.do")
    assert sum(1 for m, u in calls if u.endswith("/loginAction")) == 1


def test_failed_login_raises_once_and_backs_off_without_retry():
    handler, calls = _school(login_ok=False)
    session = skku_login.Session(transport=httpx.MockTransport(handler))
    with pytest.raises(FetchError):
        session.get("https://sce.skku.edu/sce/notice.do")
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert sum(1 for m, u in calls if u.endswith("/loginAction")) == 1  # 두 번째 Session은 쉼 구간이라 시도조차 안 함


def test_backoff_expires(monkeypatch):
    handler, calls = _school(login_ok=False)
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    real = time.time()
    monkeypatch.setattr(time, "time", lambda: real + 10**6)
    skku_login.reset()  # 새 실행(프로세스)을 흉내 낸다
    handler2, calls2 = _school()
    assert skku_login.Session(transport=httpx.MockTransport(handler2)).get("https://sce.skku.edu/sce/notice.do")


def test_missing_credentials_never_hits_network(monkeypatch):
    monkeypatch.delenv("SKKU_PW")
    handler, calls = _school()
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert calls == []


def test_error_message_never_contains_credentials():
    handler, _ = _school(login_ok=False)
    with pytest.raises(FetchError) as info:
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert "pw" not in str(info.value).replace("error-0010", "") and "cHc=" not in str(info.value)


def test_rejects_non_school_host():
    handler, calls = _school()
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://evil.example.com/x")
    assert calls == []


def test_fetch_list_uses_login_session_only_for_auth_hosts(monkeypatch, tmp_path):
    from skku_notice import fetch
    cfg = tmp_path / "s.yaml"
    cfg.write_text("sources:\n- {id: a, url: 'https://sce.skku.edu/sce/notice.do', auth: skku-login}\n- {id: b, url: 'https://ice.skku.edu/ice/notice.do'}\n", encoding="utf-8")
    monkeypatch.setattr(fetch, "SOURCES_PATH", cfg)
    handler, _ = _school()
    session = skku_login.Session(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(skku_login, "shared_session", lambda: session)
    assert fetch.fetch_list("https://sce.skku.edu/sce/notice.do", "ua", 5) == "<html>목록</html>"
    assert fetch._login_session_for("https://ice.skku.edu/ice/notice.do") is None


def test_school_name_resolving_to_private_address_is_rejected(monkeypatch):
    from skku_notice import fetch
    monkeypatch.setattr(skku_login, "_validate_notice_url", fetch._validate_notice_url)
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"10.0.0.5"})
    assert skku_login._school_host("https://sce.skku.edu/sce/notice.do") is False
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"203.252.1.1"})
    assert skku_login._school_host("https://sce.skku.edu/sce/notice.do") is True


def test_login_that_loops_back_to_login_page_tries_only_once():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        if request.url.host == "login.skku.edu" and request.url.path == "/loginAction":
            return httpx.Response(200, json={"returnCode": "success", "returnUrl": "https://sce.skku.edu/sce/ssoReturn.do"})
        if request.url.host == "login.skku.edu":
            return httpx.Response(200, text="<form>")
        return httpx.Response(302, headers={"location": "https://login.skku.edu/?retUrl=t"})

    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert sum(1 for u in calls if u.endswith("/loginAction")) == 1
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert sum(1 for u in calls if u.endswith("/loginAction")) == 1


def test_unwritable_state_means_no_login_attempt(monkeypatch):
    handler, calls = _school()
    monkeypatch.setattr(skku_login, "STATE_PATH", skku_login.Path("/proc/nope/state.json"))
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert not any(u.endswith("/loginAction") for _, u in calls)


def test_non_json_login_reply_sets_backoff_for_next_run():
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "login.skku.edu" and request.url.path == "/loginAction":
            return httpx.Response(200, text="<html>점검 중</html>")
        if request.url.host == "login.skku.edu":
            return httpx.Response(200, text="<form>")
        return httpx.Response(302, headers={"location": "https://login.skku.edu/?retUrl=t"})

    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    skku_login.reset()  # 다음 실행(새 프로세스)
    h2, calls2 = _school()
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(h2)).get("https://sce.skku.edu/sce/notice.do")
    assert not any(u.endswith("/loginAction") for _, u in calls2)


def test_success_clears_backoff_marker():
    handler, _ = _school()
    skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert not skku_login.STATE_PATH.exists()


def test_error_key_is_sanitized():
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/loginAction":
            return httpx.Response(200, json={"returnCode": "fail", "ERROR_KEY": "<script>x</script>" * 5})
        if request.url.host == "login.skku.edu":
            return httpx.Response(200, text="<form>")
        return httpx.Response(302, headers={"location": "https://login.skku.edu/?retUrl=t"})

    with pytest.raises(FetchError) as info:
        skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert "script" not in str(info.value)


def test_concurrent_login_is_refused_by_lock():
    import fcntl
    handler, calls = _school()
    lock_path = skku_login.STATE_PATH.with_suffix(".lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a") as other:
        fcntl.flock(other, fcntl.LOCK_EX)
        with pytest.raises(FetchError):
            skku_login.Session(transport=httpx.MockTransport(handler)).get("https://sce.skku.edu/sce/notice.do")
    assert not any(u.endswith("/loginAction") for _, u in calls)


def test_get_bytes_reuses_login_cookie_without_another_login():
    handler, calls = _school()
    png = b"\x89PNG\r\n\x1a\npicture"

    def with_image(request):
        if request.url.path == "/image.png":
            assert "SITE=ok" in request.headers["cookie"]
            calls.append((request.method, str(request.url)))
            return httpx.Response(200, content=png, headers={"Content-Type": "image/png"})
        return handler(request)

    session = skku_login.Session(transport=httpx.MockTransport(with_image))
    try:
        session.get("https://sce.skku.edu/sce/notice.do")
        for _ in range(2):
            image = session.get_bytes("https://sce.skku.edu/image.png")
            assert image.data == png and image.mime_type == "image/png"
        assert sum(u.endswith("/loginAction") for _, u in calls) == 1
        assert not skku_login.STATE_PATH.exists()
    finally:
        session.close()


@pytest.mark.parametrize("expired", [False, True])
def test_get_bytes_can_login_first_but_never_relogin_after_html(expired):
    handler, calls = _school()
    png = b"\x89PNG\r\n\x1a\npicture"
    logged_out = False

    def with_image(request):
        if request.url.path == "/image.png":
            calls.append((request.method, str(request.url)))
            if "SITE=ok" in request.headers.get("cookie", ""):
                if logged_out:
                    if expired:
                        return httpx.Response(302, headers={"Location": "https://login.skku.edu/"})
                    return httpx.Response(200, text='<input name="userpwd">')
                return httpx.Response(200, content=png, headers={"Content-Type": "image/png"})
            return httpx.Response(302, headers={"Location": "https://login.skku.edu/"})
        return handler(request)

    session = skku_login.Session(transport=httpx.MockTransport(with_image))
    try:
        assert session.get_bytes("https://sce.skku.edu/image.png").data == png
        assert not skku_login.STATE_PATH.exists()
        logged_out = True
        for _ in range(2):
            failure = []
            assert session.get_bytes("https://sce.skku.edu/image.png", failure=failure) is None
            assert failure == ["not-image"]
        assert sum(u.endswith("/loginAction") for _, u in calls) == 1
    finally:
        session.close()


def test_login_return_does_not_read_image_before_size_check():
    handler, calls = _school()
    read = []

    class ImageBody(httpx.SyncByteStream):
        def __iter__(self):
            read.append(True)
            yield b"too large"

    def with_image_return(request):
        if request.url.path == "/sce/ssoReturn.do":
            return httpx.Response(302, headers={"Location": "/image.png", "Set-Cookie": "SITE=ok; Path=/"},
                                  stream=ImageBody())
        if request.url.path == "/image.png":
            if "SITE=ok" in request.headers.get("cookie", ""):
                return httpx.Response(200, stream=ImageBody(), headers={
                    "Content-Type": "image/png", "Content-Length": str(13 * 1024 * 1024)})
            return httpx.Response(302, headers={"Location": "https://login.skku.edu/"})
        return handler(request)

    session = skku_login.Session(transport=httpx.MockTransport(with_image_return))
    try:
        failure = []
        assert session.get_bytes("https://sce.skku.edu/image.png", failure=failure) is None
        assert failure == ["too-large"]
        assert read == []
        assert sum(u.endswith("/loginAction") for _, u in calls) == 1
        assert skku_login.STATE_PATH.exists()  # 보호된 그림을 확인하기 전에는 쉼 표지를 유지한다.
    finally:
        session.close()


@pytest.mark.parametrize("url", [
    "https://evil.example/image.png", "http://sce.skku.edu/image.png",
    "https://sce.skku.edu.evil.example/image.png", "https://user:pass@sce.skku.edu/image.png",
])
def test_get_bytes_rejects_non_school_addresses_before_request(url):
    handler, calls = _school()
    session = skku_login.Session(transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(FetchError):
            session.get_bytes(url)
        assert not calls
    finally:
        session.close()


@pytest.mark.parametrize("location", [
    "https://evil.example/image.png", "http://semi.skku.edu/image.png",
    "https://user:pass@semi.skku.edu/image.png", "https://semi.skku.edu:8443/image.png",
    "https://private.skku.edu/image.png",
])
def test_get_bytes_validates_every_redirect(monkeypatch, location):
    from skku_notice import fetch

    monkeypatch.setattr(skku_login, "_validate_notice_url", fetch._validate_notice_url)
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: (
        {"10.0.0.5"} if host == "private.skku.edu" else {"8.8.8.8"}))
    requests, closed = [], []

    class RedirectBody(httpx.SyncByteStream):
        def __iter__(self):
            pytest.fail("redirect body was read")
            yield b""

        def close(self):
            closed.append(True)

    def handler(request):
        requests.append(request)
        return httpx.Response(302, headers={"Location": location}, stream=RedirectBody())

    session = skku_login.Session(transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(FetchError):
            session.get_bytes("https://sce.skku.edu/image.png")
        assert len(requests) == 1
        assert closed == [True]
    finally:
        session.close()



def _image_school(login_ok=True, calls=None):
    calls = calls if calls is not None else []
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 32

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        host, path = request.url.host, request.url.path
        if host == "sce.skku.edu" and path == "/img/poster.png":
            if "SITE=ok" in request.headers.get("cookie", ""):
                return httpx.Response(200, content=png, headers={"content-type": "image/png"})
            return httpx.Response(302, headers={"location": "https://login.skku.edu/?retUrl=t"})
        if host == "login.skku.edu" and path == "/":
            return httpx.Response(200, text="<form>")
        if path == "/loginAction":
            if not login_ok:
                return httpx.Response(200, json={"returnCode": "fail", "ERROR_KEY": "error-0010"})
            return httpx.Response(200, json={"returnCode": "success", "returnUrl": "https://sce.skku.edu/sce/ssoReturn.do",
                                             "pToken": "t"}, headers=[("set-cookie", "pToken=tok; Domain=.skku.edu; Path=/")])
        if path == "/sce/ssoReturn.do":
            return httpx.Response(302, headers={"location": "https://sce.skku.edu/sce/notice.do", "set-cookie": "SITE=ok; Path=/"})
        if path == "/sce/notice.do":
            return httpx.Response(200, text="<html>ok</html>")
        return httpx.Response(404)

    return handler, calls


def test_image_path_first_login_succeeds_and_clears_backoff():
    handler, calls = _image_school()
    session = skku_login.Session(transport=httpx.MockTransport(handler))
    data = session.get_bytes("https://sce.skku.edu/img/poster.png")
    assert data is not None and data.mime_type == "image/png"
    assert sum(1 for u in calls if u.endswith("/loginAction")) == 1
    assert not skku_login.STATE_PATH.exists()  # 그림이 받아졌으니 쉼 표지는 남지 않는다


def test_image_path_failed_login_sets_backoff_for_everyone():
    handler, calls = _image_school(login_ok=False)
    failure: list[str] = []
    assert skku_login.Session(transport=httpx.MockTransport(handler)).get_bytes(
        "https://sce.skku.edu/img/poster.png", failure=failure) is None
    assert failure  # 일시 실패로 분류된다
    assert skku_login.STATE_PATH.exists()
    skku_login.reset()  # 새 프로세스(수집 워커)도 쉬는 중이라 로그인하지 않는다
    h2, calls2 = _image_school()
    with pytest.raises(FetchError):
        skku_login.Session(transport=httpx.MockTransport(h2)).get("https://sce.skku.edu/sce/notice.do")
    assert not any(u.endswith("/loginAction") for u in calls2)
