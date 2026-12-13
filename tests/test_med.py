# ruff: noqa: E501  (EUC-KR 본문과 긴 주소 시험 문구)
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest
import yaml

from skku_notice import fetch, med
from skku_notice import scheduled_collection as job
from skku_notice.ocr_collection import allowed_image_url
from skku_notice.parse import ParseError, parse_detail, parse_list
from skku_notice.push_collection import safe_notice_url

FIXTURES = Path("tests/fixtures")
ARTICLE = med.article_url("4798")
IMAGE = f"{med.ORIGIN}/upload/post.png"


def raw(kind):
    return (FIXTURES / f"med_notice_{kind}_2026-12-14.html").read_bytes()


def mock_network(monkeypatch, respond):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: {"8.8.8.8"})
    client = httpx.Client
    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kw: client(transport=transport, **kw))
    monkeypatch.setattr(fetch.httpx, "get", lambda url, **kw: client(transport=transport).get(url, **kw))


def test_raw_euc_kr_fixtures_decode_through_fetch_and_parse(monkeypatch):
    # These are the original bytes, not the already converted UTF-8 samples.
    with pytest.raises(UnicodeDecodeError):
        raw("list").decode("utf-8")
    requests = []

    def respond(request):
        requests.append(str(request.url))
        kind = "list" if request.url.path == "/community_notice.asp" else "detail"
        return httpx.Response(200, content=raw(kind), headers={"Content-Type": "text/html; charset=euc-kr"})

    mock_network(monkeypatch, respond)
    html = fetch.fetch_list(med.LIST_URL, "agent", 10)
    rows = parse_list(html, "med-notice", med.LIST_URL)
    assert len(rows) == 20 and not any(n.pinned for n in rows)
    notice = next(n for n in rows if n.article_no == "4798")
    assert notice.source_id == "med-notice"
    assert notice.title == "질병결석 출석 인정 절차 변경 안내"
    assert notice.posted_on == date(2026, 11, 19) and notice.url == ARTICLE
    assert rows[0].article_no == "4811" and rows[-1].article_no == "4792"
    assert parse_list(html.replace("&pg=1", "&pg=2"), "med-notice", med.LIST_URL + "?pg=2") == rows
    detail = parse_detail(fetch.fetch_detail(ARTICLE, "agent", 10), ARTICLE)
    assert detail.body_text.startswith("안녕하세요. 의과대학 행정실입니다.")
    assert "3. 시행일: 2026.11.19.(목) ~" in detail.body_text
    assert detail.attachments == () and detail.images == ()
    assert all(bad not in detail.body_html for bad in ("<script", "<style", "style=", "제목없음"))
    assert "이메일무단수집거부" not in detail.body_text
    assert requests == [med.LIST_URL, ARTICLE]
    monkeypatch.setattr(fetch, "_stdlib_request", lambda *_: raw("detail"))
    assert "의과대학" in fetch.fetch_detail_stdlib(ARTICLE, "agent", 10)


UNSAFE_ORIGINS = [
    "http://www.skkumed.ac.kr", "https://skkumed.ac.kr", "https://evil.www.skkumed.ac.kr",
    "https://www.skkumed.ac.kr.evil.com", "https://user@www.skkumed.ac.kr",
    "https://user:pass@www.skkumed.ac.kr", "https://www.skkumed.ac.kr@evil.com",
    "https://www.skkumed.ac.kr:443", "https://www.skkumed.ac.kr:8443",
]


@pytest.mark.parametrize("origin", UNSAFE_ORIGINS)
def test_med_rejects_unsafe_authorities_before_dns(monkeypatch, origin):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: pytest.fail("DNS queried"))
    article = ARTICLE.replace(med.ORIGIN, origin)
    image = IMAGE.replace(med.ORIGIN, origin)
    with pytest.raises(fetch.UnsafeURL):
        fetch.fetch_detail(article, "agent", 10)
    with pytest.raises(fetch.UnsafeURL):
        fetch.fetch_list(med.LIST_URL.replace(med.ORIGIN, origin), "agent", 10)
    assert fetch.fetch_image(image, "agent") is None
    assert not allowed_image_url(image, shared=False)
    assert not safe_notice_url(article)
    html = raw("list").decode("cp949").replace('href="community_notice_w.asp?', f'href="{origin}/community_notice_w.asp?')
    with pytest.raises(ParseError):
        parse_list(html, "med-notice", med.LIST_URL)


@pytest.mark.parametrize("url", [
    ARTICLE + "&pg=2", ARTICLE + "#content", ARTICLE + "&number=4799",
    ARTICLE.replace("4798", "abc"), ARTICLE.replace("bcode=nt", "bcode=other"),
    ARTICLE.replace("bcode=nt", "bcode=nt&bcode=nt"), ARTICLE + "\n", " " + ARTICLE,
    ARTICLE.replace("/community_notice_w.asp", "/a/../community_notice_w.asp"),
    med.LIST_URL, IMAGE, med.ORIGIN + "/login.asp",
])
def test_med_article_policy_rejects_other_paths_queries_and_controls(monkeypatch, url):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: pytest.fail("DNS queried"))
    with pytest.raises(fetch.UnsafeURL):
        fetch.fetch_detail(url, "agent", 10)
    assert not safe_notice_url(url)


def test_med_path_rules_do_not_open_other_ac_kr_hosts(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: {"8.8.8.8"})
    fetch._validate_notice_url(med.LIST_URL, list_page=True)
    fetch._validate_notice_url(med.LIST_URL + "?pg=2", list_page=True)
    fetch._validate_notice_url(ARTICLE)
    fetch._validate_notice_url(IMAGE, https_only=True)
    assert safe_notice_url(ARTICLE)
    assert allowed_image_url(IMAGE, shared=False)
    assert not allowed_image_url(IMAGE, shared=True)
    assert not allowed_image_url(ARTICLE, shared=False)
    for bad in [IMAGE + "?x=1", IMAGE.replace(".png", ".svg"), "https://other.ac.kr/upload/post.png"]:
        assert not allowed_image_url(bad, shared=False)
        with pytest.raises(fetch.UnsafeURL):
            fetch._validate_notice_url(bad, https_only=True)


@pytest.mark.parametrize("addresses", [set(), {"127.0.0.1"}, {"10.0.0.1"}, {"::1"}, {"8.8.8.8", "192.168.1.1"}])
def test_med_ssrf_global_ip_check_remains_required(monkeypatch, addresses):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: addresses)
    for url, options in [(ARTICLE, {}), (IMAGE, {"https_only": True}), (med.LIST_URL, {"list_page": True})]:
        with pytest.raises(fetch.UnsafeURL):
            fetch._validate_notice_url(url, **options)


@pytest.mark.parametrize("strict", [False, True])
def test_med_list_and_detail_reject_redirects(monkeypatch, strict):
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.com/"})

    mock_network(monkeypatch, respond)
    with pytest.raises(fetch.FetchError, match="HTTP 302"):
        fetch.fetch_list(med.LIST_URL, "agent", 10, strict=strict)
    with pytest.raises(fetch.FetchError):
        fetch.fetch_detail(ARTICLE, "agent", 10)
    assert fetch.fetch_image(IMAGE, "agent") is None
    assert requests == [med.LIST_URL, ARTICLE, IMAGE]


def test_med_detail_filters_images_and_medical_host_links():
    detail = parse_detail('''<div class="board-view-content-wrap"><p>안내</p>
      <a href="https://www.skkumed.ac.kr/community_notice_w.asp?bcode=nt&amp;number=4799">공지</a>
      <a href="/login.asp">로그인</a><a href="https://forms.gle/example">신청</a>
      <a href="https://www.skkumed.ac.kr.evil.com/community_notice_w.asp?bcode=nt&amp;number=4798">위장</a>
      <img src="/upload/post.png"><img src="https://evil.com/post.png">
      <img src="https://www.skkumed.ac.kr:443/upload/bad.png"><img src="/upload/bad.svg">
    </div>''', ARTICLE)
    assert detail.images == (IMAGE,)
    assert "forms.gle/example" in detail.body_html and "number=4799" in detail.body_html
    assert all(bad not in detail.body_html for bad in ("login.asp", "evil.com", "bad.png", "bad.svg"))


@pytest.mark.parametrize("replacement", [
    "community_notice_w.asp?bcode=other&number=4811&pg=1",
    "community_notice_w.asp?bcode=nt&number=4811&pg=0",
    "community_notice_w.asp?bcode=nt&number=4811&pg=1&pg=2",
    "community_notice_w.asp?viewBoardId=1&itemId=" + "A" * 38,
])
def test_med_list_rejects_wrong_queries_and_cms_fallback(replacement):
    html = raw("list").decode("cp949").replace(
        "community_notice_w.asp?bcode=nt&number=4811&pg=1", replacement)
    with pytest.raises(ParseError):
        parse_list(html, "med-notice", med.LIST_URL)


def test_med_source_and_generated_catalog():
    from scripts import board_catalog

    settings = yaml.safe_load(Path("config/sources.yaml").read_text())
    source = next(s for s in settings["sources"] if s["id"] == "med-notice")
    assert source == {"id": "med-notice", "name": "의과대학 공지", "kind": "gnuboard",
                      "url": med.LIST_URL, "on_demand": True}
    assert source not in job.collection_targets(settings, set())
    assert source in job.collection_targets(settings, {"med-notice"})
    assert board_catalog.COLLEGE_BOARD["의과대학"] == "med-notice"
    assert Path("web/src/skku-boards.ts").read_text() == board_catalog.typescript()
    assert board_catalog.sources_block() in Path("config/sources.yaml").read_text()
    assert med.article_no(urlsplit(ARTICLE)) == "4798"
