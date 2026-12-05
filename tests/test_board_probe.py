import socket
from pathlib import Path

import pytest

from skku_notice import board_probe
from skku_notice.board_probe import BoardProbeError, _public_addresses, validate_candidate

FIXTURES = Path(__file__).parent / "fixtures"
BIOCONV = "https://bioconv.skku.edu"
HOME_PATH = "/bioconv/index.do"
NOTICE_PATH = "/bioconv/notice.do"


@pytest.mark.parametrize("url", [
    "http://www.skku.edu/a.do",
    "https://skku.edu.example.com/a.do",
    "https://user@www.skku.edu/a.do",
    "https://www.skku.edu:444/a.do",
    "https://www.skku.edu/a.do?mode=delete",
    "https://www.skku.edu/a/../b.do",
    "https://www.skku.edu/%2e%2e/a.do",
    "https://www.skku.edu/a.do#x",
])
def test_candidate_rejects_untrusted_or_action_urls(url):
    with pytest.raises(BoardProbeError):
        validate_candidate(url)


def test_candidate_canonicalizes_school_url():
    assert validate_candidate(" https://WWW.SKKU.EDU/skku/notice.do ").url == (
        "https://www.skku.edu/skku/notice.do"
    )


def test_dns_must_contain_only_public_addresses(monkeypatch):
    def answers(*_args, **_kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 443))
                for ip in ("8.8.8.8", "127.0.0.1")]

    monkeypatch.setattr(socket, "getaddrinfo", answers)
    with pytest.raises(BoardProbeError):
        _public_addresses("www.skku.edu")


def test_probe_verifies_list_and_detail_without_model(monkeypatch):
    listing = (FIXTURES / "skku_notice01_list_2026-11-02.html").read_text()
    detail = (FIXTURES / "skku_notice01_view_141498_2026-11-02.html").read_text()
    calls = []

    def get(host, target, **_kwargs):
        calls.append(target)
        if target == "/robots.txt":
            return "User-agent: *\nAllow: /"
        return detail if "?" in target else listing

    monkeypatch.setattr(board_probe, "_get", get)
    monkeypatch.setattr(board_probe.time, "sleep", lambda _: None)
    board, notices = board_probe.probe_board("https://www.skku.edu/skku/notice.do")
    assert board.url == "https://www.skku.edu/skku/notice.do"
    assert len(notices) > 0
    assert calls == ["/robots.txt", "/skku/notice.do", notices[0].url.removeprefix("https://www.skku.edu")]


@pytest.fixture
def bioconv_probe(monkeypatch):
    pages = {
        "/robots.txt": "User-agent: *\nAllow: /",
        HOME_PATH: (FIXTURES / "bioconv_home.html").read_text(),
        NOTICE_PATH: (FIXTURES / "bioconv_notice_list_2026-12-05.html").read_text(),
    }
    calls = []

    def get(host, target, *, limit=board_probe.MAX_BODY):
        assert host == "bioconv.skku.edu"
        assert limit == (128 * 1024 if target == "/robots.txt" else board_probe.MAX_BODY)
        calls.append(target)
        if target.startswith(f"{NOTICE_PATH}?mode=view&articleNo="):
            return '<div class="board-view-content-wrap">공지 본문</div>'
        return pages[target]

    monkeypatch.setattr(board_probe, "_get", get)
    monkeypatch.setattr(board_probe.time, "sleep", lambda seconds: calls.append(seconds))
    return pages, calls


@pytest.mark.parametrize("empty_list", [False, True], ids=["parse-error", "zero-notices"])
def test_probe_follows_notice_link_from_home(monkeypatch, bioconv_probe, empty_list):
    _, calls = bioconv_probe
    if empty_list:
        parse_list = board_probe.parse_list

        def parse_with_empty_home(html, source_id, url):
            return [] if url == BIOCONV + HOME_PATH else parse_list(html, source_id, url)

        monkeypatch.setattr(board_probe, "parse_list", parse_with_empty_home)

    candidate, notices = board_probe.probe_board(BIOCONV + HOME_PATH)

    assert candidate.url == BIOCONV + NOTICE_PATH
    detail_path = notices[0].url.removeprefix(BIOCONV)
    assert detail_path.startswith(f"{NOTICE_PATH}?mode=view&articleNo=")
    assert calls == ["/robots.txt", 1.5, HOME_PATH, 1.5, NOTICE_PATH, 1.5, detail_path]


@pytest.mark.parametrize("empty_list", [False, True], ids=["parse-error", "zero-notices"])
def test_probe_does_not_swap_a_non_home_board_for_its_notice_link(monkeypatch, bioconv_probe, empty_list):
    pages, calls = bioconv_probe
    board = "/bioconv/graduate-notice.do"
    pages[board] = pages[HOME_PATH]   # 메뉴에 공지사항 링크가 있는, 비어 있거나 읽히지 않는 진짜 게시판
    if empty_list:
        monkeypatch.setattr(board_probe, "parse_list", lambda *_args: [])

    with pytest.raises(board_probe.BoardProbeError):
        board_probe.probe_board(BIOCONV + board)

    assert NOTICE_PATH not in calls


@pytest.mark.parametrize("link", [
    '<a href="https://www.skku.edu/bioconv/notice.do">공지사항</a>',
    '<a href="/bioconv-other/notice.do">공지사항</a>',
    '<a href="/bioconv/notice.do?mode=view">공지사항</a>',
    '<a href="/bioconv/notice.do#board">공지사항</a>',
    '<a href="http://bioconv.skku.edu/bioconv/notice.do">공지사항</a>',
    '<a href="/bioconv/notice.html">공지사항</a>',
    '<a href="/bioconv/notice.do">학과 소개</a>',
])
def test_probe_ignores_ineligible_home_link(bioconv_probe, link):
    pages, calls = bioconv_probe
    pages[HOME_PATH] = link

    with pytest.raises(BoardProbeError, match="unsupported board"):
        board_probe.probe_board(BIOCONV + HOME_PATH)

    assert calls == ["/robots.txt", 1.5, HOME_PATH]


@pytest.mark.parametrize("other_label", ["학부 공지", "공지사항"])
def test_probe_prefers_exact_label_then_notice_path_then_first_link(bioconv_probe, other_label):
    pages, calls = bioconv_probe
    pages[HOME_PATH] = (
        f'<a href="notice-first.do">{other_label}</a>'
        '<a href="board.do">공지사항</a>'
        f'<a href="{BIOCONV}{NOTICE_PATH}"><span>공지사항</span></a>'
        '<a href="another-notice.do">공지사항</a>'
    )
    expected_path = NOTICE_PATH if other_label == "학부 공지" else "/bioconv/notice-first.do"
    pages[expected_path] = "<p>선택한 게시판</p>"

    with pytest.raises(BoardProbeError, match="unsupported board"):
        board_probe.probe_board(BIOCONV + HOME_PATH)

    assert calls == ["/robots.txt", 1.5, HOME_PATH, 1.5, expected_path]


def test_probe_checks_robots_before_following_home_link(bioconv_probe):
    pages, calls = bioconv_probe
    pages["/robots.txt"] = f"User-agent: *\nDisallow: {NOTICE_PATH}"

    with pytest.raises(BoardProbeError, match="not allowed"):
        board_probe.probe_board(BIOCONV + HOME_PATH)

    assert calls == ["/robots.txt", 1.5, HOME_PATH]


def test_probe_does_not_follow_a_second_home_link(bioconv_probe):
    pages, calls = bioconv_probe
    pages[NOTICE_PATH] = '<a href="/bioconv/next.do">공지사항</a>'

    with pytest.raises(BoardProbeError, match="unsupported board"):
        board_probe.probe_board(BIOCONV + HOME_PATH)

    assert calls == ["/robots.txt", 1.5, HOME_PATH, 1.5, NOTICE_PATH]


def test_probe_stops_before_page_when_robots_disallows(monkeypatch):
    calls = []

    def get(host, target, **_kwargs):
        calls.append(target)
        return "User-agent: *\nDisallow: /"

    monkeypatch.setattr(board_probe, "_get", get)
    with pytest.raises(BoardProbeError, match="not allowed"):
        board_probe.probe_board("https://www.skku.edu/skku/notice.do")
    assert calls == ["/robots.txt"]


@pytest.mark.parametrize("robots", ["<html>not a robots file</html>", "User-agent: *\nDisallow: /*/admin"])
def test_unreadable_or_unsupported_robots_rules_fail_closed(robots):
    assert not board_probe._robots_allows(robots, "https://www.skku.edu/notice.do")


def test_shared_detail_cannot_change_host_or_execute_action(monkeypatch):
    monkeypatch.setattr(board_probe, "_get", lambda *_a, **_k: pytest.fail("request sent"))
    for url in ("https://evil.skku.edu/notice.do?mode=view&articleNo=1",
                "https://www.skku.edu/notice.do?mode=delete&articleNo=1"):
        with pytest.raises(BoardProbeError):
            board_probe.fetch_shared_page("https://www.skku.edu/notice.do", url)
