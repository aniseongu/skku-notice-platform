from datetime import date, datetime
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import httpx
import pytest
import yaml

from skku_notice import fetch, pharm
from skku_notice import scheduled_collection as job
from skku_notice.ocr_collection import allowed_image_url
from skku_notice.parse import ParseError, parse_detail, parse_list
from skku_notice.push_collection import safe_notice_url

FIXTURES = Path("tests/fixtures")
ARTICLE = pharm.article_url("2835")
IMAGE = f"{pharm.ORIGIN}/data/editor/2612/post.png"


def test_pharm_fixture_list_normalizes_protocol_relative_urls_dates_numbers_and_pins():
    html = (FIXTURES / "pharm_notice_list_2026-12-14.html").read_text()
    notices = parse_list(html, "pharm-notice", pharm.LIST_URL)
    assert len(notices) == 10
    assert sum(n.pinned for n in notices) == 9
    first = notices[0]
    assert first.source_id == "pharm-notice" and first.article_no == "2835"
    assert first.posted_on == date(2026, 12, 7) and first.url == ARTICLE
    assert first.title == "[대학원] 2027년 2월 학위취득 예정 대학원생 학위논문 작성ㆍ제출 안내"
    assert notices[-1].article_no == "2839"  # displayed row number is 2718
    assert notices[-1].posted_on == date(2026, 12, 8)
    assert notices[-1].title.startswith("[식품의약품안전처]")
    assert notices[-1].url == pharm.article_url("2839")
    assert parse_list(html, "pharm-notice", pharm.LIST_URL + "&page=2") == notices
    assert all(n.url.startswith("https://pharm.skku.edu/") for n in notices)
    for date_text in ("26-12-07", "18:30"):
        changed = parse_list(html.replace("2026-12-07", date_text), "pharm-notice", pharm.LIST_URL)
        expected = date(2026, 12, 7) if date_text != "18:30" else datetime.now(ZoneInfo("Asia/Seoul")).date()
        assert changed[0].posted_on == expected


@pytest.mark.parametrize("replacement", [
    "//pharm.skku.edu.evil.com", "//other.skku.edu", "http://pharm.skku.edu",
    "//user@pharm.skku.edu", "//pharm.skku.edu:443",
])
def test_list_rejects_unsafe_article_urls(replacement):
    html = (FIXTURES / "pharm_notice_list_2026-12-14.html").read_text()
    with pytest.raises(ParseError):
        parse_list(html.replace("//pharm.skku.edu", replacement), "pharm-notice", pharm.LIST_URL)


def test_pharm_fixture_detail_reads_body_and_links_attachments_to_original():
    detail = parse_detail((FIXTURES / "pharm_notice_detail_2026-12-14.html").read_text(), ARTICLE)
    assert detail.body_text.startswith("2027년 2월 학위취득 예정자")
    assert "27. 1. 13.(수) 17:00까지" in detail.body_text
    assert "학위논문 공개 유예 신청 안내" not in detail.body_text  # neighbouring article
    assert [a[2] for a in detail.attachments] == ["HWP", "HWP", "PDF"]
    assert all(a[1] == ARTICLE for a in detail.attachments)
    assert detail.images == ()
    assert 'href="https://survey.k-stat.go.kr/emdh"' in detail.body_html
    assert "style=" not in detail.body_html and "<script" not in detail.body_html


def test_pharm_detail_filters_images_links_and_download_endpoints():
    detail = parse_detail('''
      <section id="bo_view"><div class="bo_file">
        <a href="/bbs/download.php?bo_table=notice&amp;wr_id=2835&amp;no=0">양식.hwp</a>
        <a href="/bbs/download.php?bo_table=notice&amp;wr_id=2834&amp;no=0">다른 글.pdf</a>
        <a href="https://evil.com/bbs/download.php?bo_table=notice&amp;wr_id=2835&amp;no=0">위장.pdf</a>
      </div></section>
      <div id="bo_v_img"><img src="//pharm.skku.edu/data/file/notice/attached.jpg"></div>
      <div id="bo_v_con"><p>안내</p>
        <a href="//pharm.skku.edu/bbs/board.php?bo_table=notice&amp;wr_id=2839">다른 공지</a>
        <a href="/bbs/login.php">로그인</a>
        <a href="https://pharm.skku.edu.evil.com/bbs/board.php?bo_table=notice&amp;wr_id=2835">위장</a>
        <a href="https://forms.gle/example">신청</a>
        <img src="//pharm.skku.edu/data/editor/2612/post.png">
        <img src="https://evil.com/picture.png">
        <img src="https://pharm.skku.edu:443/data/file/notice/bad.png">
        <img src="/data/file/news/wrong-board.png">
      </div>''', ARTICLE)
    assert detail.attachments == (("양식.hwp", ARTICLE, "HWP", None),)
    assert detail.images == (f"{pharm.ORIGIN}/data/file/notice/attached.jpg", IMAGE)
    assert pharm.article_url("2839").replace("&", "&amp;") in detail.body_html
    assert "forms.gle/example" in detail.body_html
    assert all(bad not in detail.body_html for bad in ("login.php", "evil.com", "bad.png", "wrong-board"))


@pytest.mark.parametrize("origin", [
    "http://pharm.skku.edu", "https://pharm.skku.edu.evil.com", "https://evil.pharm.skku.edu",
    "https://user@pharm.skku.edu", "https://user:pass@pharm.skku.edu",
    "https://pharm.skku.edu@evil.com", "https://pharm.skku.edu:443", "https://pharm.skku.edu:8443",
])
def test_pharm_rejects_unsafe_authorities_before_dns(monkeypatch, origin):
    article = ARTICLE.replace(pharm.ORIGIN, origin)
    image = IMAGE.replace(pharm.ORIGIN, origin)
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: pytest.fail("DNS queried"))
    with pytest.raises(fetch.UnsafeURL):
        fetch.fetch_list(pharm.LIST_URL.replace(pharm.ORIGIN, origin), "agent", 10, strict=True)
    with pytest.raises(fetch.UnsafeURL):
        fetch.fetch_detail(article, "agent", 10)
    assert fetch.fetch_image(image, "agent") is None
    assert not allowed_image_url(image, shared=False)
    assert not safe_notice_url(article)


@pytest.mark.parametrize("url", [
    ARTICLE + "&page=2", ARTICLE + "#content", ARTICLE + "&wr_id=2836",
    ARTICLE.replace("2835", "abc"), ARTICLE.replace("bo_table=notice", "bo_table=news"),
    ARTICLE.replace("bo_table=notice", "bo_table=notice&bo_table=notice"),
    ARTICLE.replace("/bbs/board.php", "/bbs/../bbs/board.php"), ARTICLE + "\n", " " + ARTICLE,
    pharm.LIST_URL, IMAGE, f"{pharm.ORIGIN}/bbs/login.php",
    f"{pharm.ORIGIN}/bbs/download.php?bo_table=notice&wr_id=2835&no=0",
])
def test_pharm_article_policy_rejects_other_paths_and_queries(monkeypatch, url):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: pytest.fail("DNS queried"))
    with pytest.raises(fetch.UnsafeURL):
        fetch.fetch_detail(url, "agent", 10)
    assert not safe_notice_url(url)


def test_pharm_fetch_ocr_and_push_use_separate_path_rules(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: {"8.8.8.8"})
    fetch._validate_notice_url(pharm.LIST_URL, list_page=True)
    fetch._validate_notice_url(pharm.LIST_URL + "&page=2", list_page=True)
    fetch._validate_notice_url(ARTICLE)
    fetch._validate_notice_url(IMAGE, https_only=True)
    assert safe_notice_url(ARTICLE)
    assert allowed_image_url(IMAGE, shared=False)
    assert not allowed_image_url(IMAGE, shared=True)
    assert not allowed_image_url(ARTICLE, shared=False)
    for bad in (IMAGE + "?x=1", IMAGE.replace(".png", ".svg"), IMAGE.replace("/editor/2612/", "/file/news/")):
        assert not allowed_image_url(bad, shared=False)
        with pytest.raises(fetch.UnsafeURL):
            fetch._validate_notice_url(bad, https_only=True)


@pytest.mark.parametrize("strict", [False, True])
def test_pharm_list_redirect_is_rejected_even_without_explicit_strict(monkeypatch, strict):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: {"8.8.8.8"})
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.com/"})

    client = httpx.Client
    monkeypatch.setattr(fetch.httpx, "Client",
                        lambda **kw: client(transport=httpx.MockTransport(respond), **kw))
    with pytest.raises(fetch.FetchError, match="HTTP 302"):
        fetch.fetch_list(pharm.LIST_URL, "agent", 10, strict=strict)
    assert requests == [pharm.LIST_URL]


def test_pharm_detail_and_image_reject_redirects(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: {"8.8.8.8"})
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.com/"})

    transport = httpx.MockTransport(respond)
    client = httpx.Client
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kw: client(transport=transport, **kw))
    monkeypatch.setattr(fetch.httpx, "get", lambda url, **kw: client(transport=transport).get(url, **kw))
    with pytest.raises(fetch.FetchError):
        fetch.fetch_detail(ARTICLE, "agent", 10)
    assert fetch.fetch_image(IMAGE, "agent") is None
    assert requests == [ARTICLE, IMAGE]


def test_pharm_source_is_on_demand_gnuboard_and_generated_catalog_is_current():
    from scripts import board_catalog

    settings = yaml.safe_load(Path("config/sources.yaml").read_text())
    source = next(s for s in settings["sources"] if s["id"] == "pharm-notice")
    assert source == {"id": "pharm-notice", "name": "약학대학 공지", "kind": "gnuboard",
                      "url": pharm.LIST_URL, "on_demand": True}
    assert source not in job.collection_targets(settings, set())
    assert source in job.collection_targets(settings, {"pharm-notice"})
    assert board_catalog.COLLEGE_BOARD["약학대학"] == "pharm-notice"
    assert Path("web/src/skku-boards.ts").read_text() == board_catalog.typescript()
    assert board_catalog.sources_block() in Path("config/sources.yaml").read_text()
    assert pharm.article_no(urlsplit(ARTICLE)) == "2835"
