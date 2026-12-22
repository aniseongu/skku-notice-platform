# ruff: noqa: E501
from datetime import datetime

import pytest

from skku_notice import club_blog as cb
from skku_notice import scheduled_collection as job
from skku_notice.deadline import KST
from skku_notice.fetch import FetchError
from skku_notice.parse import ParseError

NOW = datetime(2026, 12, 22, 10, 0, tzinfo=KST)
CLUB = {"id": 7, "name": "패거리", "kind": "central", "flagged": None,
        "links": [{"type": "homepage", "url": "https://blog.naver.com/pagGeori"}]}

RSS = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>패거리</title>
<item><title>[패거리] 2027 신입 부원 모집 (010-1234-5678)</title>
<link>https://blog.naver.com/paggeori/223000001?fromRss=true&amp;trackingCode=rss</link>
<pubDate>Mon, 21 Dec 2026 09:00:00 +0900</pubDate>
<description>&lt;p&gt;신입 부원을 모집해요. 모집 기간 12.21~12.30 지원 https://forms.gle/abc123 문의 a@b.com&lt;/p&gt;</description></item>
<item><title>정기 공연 후기</title><link>https://blog.naver.com/paggeori/223000002</link>
<pubDate>Sun, 20 Dec 2026 09:00:00 +0900</pubDate><description>즐거웠어요</description></item>
<item><title>[패거리] 신입 부원 모집</title><link>https://evil.example/paggeori/1</link>
<pubDate>Mon, 21 Dec 2026 09:00:00 +0900</pubDate><description>12.30까지</description></item>
</channel></rss>""".encode()


@pytest.mark.parametrize("url,expected", [
    ("https://blog.naver.com/paggeori", "https://rss.blog.naver.com/paggeori.xml"),
    ("http://m.blog.naver.com/paggeori/223000001", "https://rss.blog.naver.com/paggeori.xml"),
    ("https://blog.naver.com/PostList.naver?blogId=paggeori&categoryNo=3", "https://rss.blog.naver.com/paggeori.xml"),
    ("https://myclub.tistory.com/", "https://myclub.tistory.com/rss"),
    ("https://myclub.tistory.com/12", "https://myclub.tistory.com/rss"),
    ("https://www.tistory.com", None), ("https://a.b.tistory.com", None),
    ("https://evil.com/blog.naver.com/x", None), ("https://cafe.naver.com/club", None),
    ("https://user@blog.naver.com/abc", None), ("https://blog.naver.com/", None),
    ("https://www.instagram.com/club", None), ("", None),
])
def test_feed_url_patterns(url, expected):
    feed = cb.blog_feed(url)
    assert (feed.url if feed else None) == expected


def test_parse_and_row_keep_no_body_and_only_blog_links():
    feed = cb.blog_feed("https://blog.naver.com/paggeori")
    items = cb.parse_feed(RSS, feed)
    assert [i.link for i in items] == ["https://blog.naver.com/paggeori/223000001", "https://blog.naver.com/paggeori/223000002"]
    rows = [r for r in (cb.build_row(i, CLUB, NOW) for i in items) if r]
    assert len(rows) == 1
    row = rows[0]
    assert row["origin"] == "blog" and row["club_id"] == 7 and row["category"] == "central"
    assert row["apply_url"] == "https://forms.gle/abc123" and row["url"].startswith("https://blog.naver.com/paggeori/")
    assert row["deadline"].startswith("2026-12-30") and row["article_no"].isdigit()
    assert "010" not in row["title"] and "a@b.com" not in str(row)
    assert row["body"] == "모집 기간 12.21~12.30 · 지원 링크 있음" and "신입 부원을" not in str(row)


def test_atom_and_dtd_and_garbage():
    feed = cb.blog_feed("https://myclub.tistory.com/")
    atom = """<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>신입 부원 모집</title>
      <link rel="alternate" href="https://myclub.tistory.com/5"/><published>2026-12-20T00:00:00Z</published>
      <summary>12월 31일까지 모집</summary></entry></feed>""".encode()
    assert [i.link for i in cb.parse_feed(atom, feed)] == ["https://myclub.tistory.com/5"]
    with pytest.raises(ParseError):
        cb.parse_feed(b'<!DOCTYPE x [<!ENTITY a "b">]><rss><channel/></rss>', feed)
    with pytest.raises(ParseError):
        cb.parse_feed(b"<html></html>", feed)


def test_stale_expired_and_always():
    club = dict(CLUB)
    old = cb.Item("신입 부원 모집", "https://blog.naver.com/paggeori/1", datetime(2026, 10, 1, tzinfo=KST), "")
    assert cb.build_row(old, club, NOW) is None
    ended = cb.Item("신입 부원 모집", "https://blog.naver.com/paggeori/2", datetime(2026, 11, 1, tzinfo=KST), "11월 10일까지")
    assert cb.build_row(ended, club, NOW) is None
    always = cb.Item("부원 상시 모집", "https://blog.naver.com/paggeori/3", datetime(2026, 10, 1, tzinfo=KST), "")
    assert cb.build_row(always, club, NOW)["always_open"] is True


def _clubs(n):
    return [{"id": i, "name": f"동아리{i}", "kind": "central", "links": [{"url": f"https://blog.naver.com/club{i:03d}"}]} for i in range(1, n + 1)]


def test_collect_caps_30_feeds_rotates_and_paces():
    calls, sleeps = [], []
    def fetch(url):
        calls.append(url)
        return RSS
    cb.collect(fetch, NOW, _clubs(70), {"max_feeds": 99}, sleep=sleeps.append)
    assert len(calls) == 30 and len(set(calls)) == 30 and len(sleeps) == 29 and all(s >= 0 for s in sleeps)
    nxt = []
    cb.collect(lambda u: nxt.append(u) or RSS, datetime(2026, 12, 23, 10, tzinfo=KST), _clubs(70), None, sleep=lambda s: None)
    assert set(nxt) != set(calls)


def test_collect_survives_single_failure_but_raises_when_all_fail():
    def flaky(url):
        if url.endswith("club001.xml"):
            raise FetchError("x")
        return RSS.replace(b"paggeori", url.rsplit("/", 1)[1][:-4].encode())
    rows = cb.collect(flaky, NOW, _clubs(2), None, sleep=lambda s: None)
    assert rows
    def broken(url):
        raise FetchError("x")

    with pytest.raises(FetchError):
        cb.collect(broken, NOW, _clubs(2), None, sleep=lambda s: None)


class Store:
    restricted = False
    def __init__(self):
        self.state, self.posts = {}, []
    def club_state(self, key):
        return self.state.get(key)

    def set_club_state(self, key, stamp):
        self.state[key] = datetime.fromisoformat(stamp)

    def club_names(self):
        return [CLUB]

    def club_upsert_posts(self, rows):
        self.posts.append(rows)
        return len(rows)

    def club_sweep(self):
        return {}

    def touch_club_sources(self, stamp):
        pass


def test_run_club_collection_uses_daily_gate_and_never_calls_everytime():
    settings = {"user_agent": "t", "timeout_seconds": 1, "request_gap_seconds": 0,
                "clubs": {"directory": [], "blog_feeds": {"max_feeds": 30}}}
    store, calls = Store(), []
    def fetch(url):
        calls.append(url)
        return RSS
    assert job.run_club_collection(settings, store, NOW, blog_fetch=fetch) == 0
    assert len(calls) == 1 and len(store.posts[0]) == 1 and "blog-feeds" in store.state
    job.run_club_collection(settings, store, NOW.replace(hour=11), blog_fetch=fetch)
    assert len(calls) == 1
    assert not hasattr(job, "everytime")


def test_billion_laughs_doctype_and_oversize_rejected():
    feed = cb.blog_feed("https://blog.naver.com/paggeori")
    laughs = b'<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><rss><channel><item><title>&lol2;</title></item></channel></rss>'
    for bad in (laughs, b"<rss>" + b" " * 5000 + b"<!doctype x></rss>", b"<rss><channel>" + b"x" * 5000 + b"<!ENTITY a 'b'></channel></rss>",
                b"<rss><channel></channel></rss>" + b"\n" * (cb.MAX_BYTES + 1), "<rss/>".encode("utf-16")):
        with pytest.raises(ParseError):
            cb.parse_feed(bad, feed)


def test_cross_blog_and_other_host_links_dropped():
    feed = cb.blog_feed("https://blog.naver.com/paggeori")
    links = ["https://blog.naver.com/other/223000001", "https://blog.naver.com.evil.com/paggeori/1", "http://blog.naver.com/paggeori/1",
             "https://blog.naver.com:8443/paggeori/1", "https://u@blog.naver.com/paggeori/1", "https://blog.naver.com/paggeori/abc",
             "https://evil.com/paggeori/1"]
    xml = "<rss><channel>" + "".join(f"<item><title>모집</title><link>{u}</link></item>" for u in links) + "</channel></rss>"
    assert cb.parse_feed(xml.encode(), feed) == []
    tfeed = cb.blog_feed("https://myclub.tistory.com/")
    txml = "<rss><channel>" + "".join(f"<item><title>모집</title><link>{u}</link></item>" for u in
        ["https://other.tistory.com/1", "https://myclub.tistory.com.evil.com/1", "https://myclub.tistory.com:444/1", "http://myclub.tistory.com/1", "https://myclub.tistory.com/"]) + "</channel></rss>"
    assert cb.parse_feed(txml.encode(), tfeed) == []
    assert cb.allowed_apply_url("https://forms.gle:443/a") is False and cb.allowed_apply_url("https://forms.gle/a") is True


def test_operator_blog_link_is_a_feed_target_and_comes_first():
    club = {"id": 3, "name": "운영 동아리", "links": [{"type": "homepage", "url": "https://old.tistory.com"}],
            "op_links": [{"type": "blog", "url": "https://blog.naver.com/opblog"}, {"type": "instagram", "url": "https://www.instagram.com/x/"}]}
    [(found, feed)] = cb.feed_targets([club])
    assert found is club and feed.url == "https://rss.blog.naver.com/opblog.xml"


def test_blog_posts_always_belong_to_the_feed_owner_even_if_the_title_names_another_club():
    other = {"id": 99, "name": "다른동아리", "kind": "federation"}
    item = cb.Item("[다른동아리] 연합 동아리 신입 부원 모집", "https://blog.naver.com/paggeori/5", NOW, "12월 30일까지 모집")
    row = cb.build_row(item, CLUB, NOW)
    assert row["club_id"] == 7 and row["category"] == "central" and other["id"] != row["club_id"]
