from datetime import date
from pathlib import Path

import httpx
import pytest

from skku_notice import fetch, ssu
from skku_notice.fetch import UnsafeURL
from skku_notice.ocr_collection import allowed_image_url
from skku_notice.parse import ParseError, parse_detail, parse_list
from skku_notice.push_collection import safe_notice_url
from skku_notice.scheduled_collection import collection_targets

LIST = Path("tests/fixtures/ssu_notice_list_2026-12-24.html").read_text(encoding="utf-8")
DETAIL = Path("tests/fixtures/ssu_notice_detail_2026-12-24.html").read_text(encoding="utf-8")
ARTICLE = ssu.article_url("121")


def test_list_uses_bid_full_title_date_and_pin():
    notices = parse_list(LIST, "ssu-notice", ssu.LIST_URL)
    assert [(n.article_no, n.posted_on, n.pinned) for n in notices] == [
        ("121", date(2026, 12, 14), True), ("119", date(2026, 11, 5), True),
        ("120", date(2026, 11, 18), False), ("101", date(2026, 7, 10), False),
    ]
    assert notices[0].url == ARTICLE
    assert notices[3].title == '반도체소자측정실험(ICE3057)" 직권 배정 신청 안내'


def test_detail_keeps_body_table_image_and_attachments():
    detail = parse_detail(DETAIL, ARTICLE)
    assert "조사 대상" in detail.body_text and "첨부파일" not in detail.body_text
    assert 'colspan="2"' in detail.body_html and 'rowspan="2"' in detail.body_html
    assert detail.images == ("https://sce.skku.edu/_res/editor_image/2026/10/sample.JPG",)
    assert "javascript" not in detail.body_html and "https://forms.gle/sample" in detail.body_html
    name, url, kind, size = detail.attachments[0]
    assert (name, kind, size) == ("(필독) 연계전공.pdf", "PDF", "1017.62KB")
    assert url == f"{ssu.ORIGIN}/index.php?mt=data&cp=oxbbs&cm=oxbbs&oxid=1&cmd=download&BID=121&CID=169"
    assert len(detail.attachments) == 2


@pytest.mark.parametrize("url", [
    ARTICLE.replace("https:", "http:"),
    ARTICLE.replace(".edu/", ".edu:443/"),
    ARTICLE.replace("mp=4_1", "mp=4_2"),
    ARTICLE.replace("cmd=view", "cmd=edit"),
    ARTICLE + "&x=1",
    ssu.LIST_URL,
])
def test_only_the_article_shape_is_read(monkeypatch, url):
    with pytest.raises(ParseError):
        parse_detail(DETAIL, url)
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: pytest.fail("DNS queried"))
    with pytest.raises(UnsafeURL):
        fetch.fetch_detail(url, "agent", 10)


def test_workers_allow_article_and_school_images(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    fetch._validate_notice_url(ARTICLE)
    assert safe_notice_url(ARTICLE)
    assert allowed_image_url(f"{ssu.ORIGIN}/_data/sample.png", shared=False)


def test_list_fetch_accepts_only_the_board_and_does_not_follow_redirects(monkeypatch):
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda host: {"8.8.8.8"})
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://evil.example/"})

    client = httpx.Client
    monkeypatch.setattr(fetch.httpx, "Client",
                        lambda **kwargs: client(transport=httpx.MockTransport(respond), **kwargs))
    with pytest.raises(fetch.FetchError, match="HTTP 302"):
        fetch.fetch_list(ssu.LIST_URL, "agent", 10)
    with pytest.raises(UnsafeURL):
        fetch.fetch_list(ssu.LIST_URL + "&x=1", "agent", 10)
    assert requests == [ssu.LIST_URL]


def test_board_is_collected_only_when_subscribed():
    settings = {"sources": [{"id": "ssu-notice", "kind": "oxbbs", "url": ssu.LIST_URL, "on_demand": True},
                            {"id": "cse-notice", "kind": "skku-cms", "url": "https://cse.skku.edu/x"}]}
    assert [s["id"] for s in collection_targets(settings, set())] == ["cse-notice"]
    assert len(collection_targets(settings, {"ssu-notice"})) == 2
