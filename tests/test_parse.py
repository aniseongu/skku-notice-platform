from datetime import date
from pathlib import Path

import pytest

from skku_notice import tollgate
from skku_notice.parse import ParseError, parse_detail, parse_list, tollgate_embedded_image

BOOTCAMP = "https://aibootcamp-skku.co.kr/news"


def test_aibootcamp_list_keeps_pinned_notices_and_canonical_article_numbers():
    html = Path("tests/fixtures/aibootcamp_news_list_2026-11-21.html").read_text(encoding="utf-8")
    notices = parse_list(html, "aibootcamp-news", BOOTCAMP)
    pinned, regular = notices[0], notices[6]
    assert len(notices) == 15
    assert sum(notice.pinned for notice in notices) == 6
    assert (pinned.article_no, pinned.posted_on, pinned.url, pinned.pinned) == (
        "45", date(2026, 11, 20), f"{BOOTCAMP}/45", True,
    )
    assert pinned.title.startswith("반도체설계교육센터(IDEC) 수강생 모집")
    assert (regular.article_no, regular.posted_on, regular.pinned) == ("41", date(2026, 10, 12), False)
    second_page = html.replace("/news/45", "/news/45?page=2")
    assert parse_list(second_page, "aibootcamp-news", BOOTCAMP + "?page=2") == notices
    with pytest.raises(ParseError):
        parse_list(html.replace(".co.kr/news/45", ".co.kr.evil.com/news/45"), "aibootcamp-news", BOOTCAMP)


def test_aibootcamp_detail_reads_the_body_and_images_above_the_editor():
    html = Path("tests/fixtures/aibootcamp_news_detail_2026-11-21.html").read_text(encoding="utf-8")
    detail = parse_detail(html, f"{BOOTCAMP}/41")
    assert "이수 신청" in detail.body_text
    assert len(detail.images) == 1
    assert detail.images[0].startswith("https://aibootcamp-skku.co.kr/data/file/news/thumb-")
    assert "<p>" in detail.body_html
    assert "style=" not in detail.body_html


def test_aibootcamp_attachments_link_to_the_original_and_detail_filters_unsafe_urls():
    url = f"{BOOTCAMP}/31"
    detail = parse_detail("""
        <div id="bo_v_con"><p>안내</p>
          <a href="/news/45">공지</a><a href="/bbs/login.php">다른 경로</a>
          <a href="https://aibootcamp-skku.co.kr.evil.com/news/45">위장</a>
          <a href="https://forms.gle/example">신청</a>
          <img src="https://aibootcamp-skku.co.kr:443/data/file/news/bad.png">
          <img src="/data/editor/2611/post.png">
        </div>
        <section id="bo_v_file">
          <a href="/bbs/download.php?bo_table=news&amp;wr_id=31&amp;no=0&amp;nonce=sample">
            <strong>양식.hwp</strong> (58.0K)
          </a>
          <a href="/bbs/download.php?bo_table=news&amp;wr_id=30&amp;no=0&amp;nonce=sample">
            <strong>다른 글.hwp</strong>
          </a>
        </section>
    """, url)
    assert detail.attachments == (("양식.hwp", f"{url}#bo_v_file", "HWP", "58.0K"),)
    assert detail.images == ("https://aibootcamp-skku.co.kr/data/editor/2611/post.png",)
    assert f'href="{BOOTCAMP}/45"' in detail.body_html
    assert 'href="https://forms.gle/example"' in detail.body_html
    assert all(bad not in detail.body_html for bad in ("login.php", "evil.com", "bad.png"))


@pytest.mark.parametrize(
    ("source_id", "url", "expected_count", "expected_pinned", "first_no"),
    [
        ("skku-notice01", "https://www.skku.edu/skku/campus/skk_comm/notice01.do", 15, 5, "141498"),
        ("cse-notice", "https://cse.skku.edu/cse/notice.do", 10, 0, "227923"),
    ],
)
def test_fixtures(source_id: str, url: str, expected_count: int, expected_pinned: int, first_no: str) -> None:
    path = Path("tests/fixtures") / f"{source_id.replace('-', '_')}_list_2026-11-02.html"
    notices = parse_list(path.read_text(encoding="utf-8"), source_id, url)
    assert len(notices) == expected_count
    assert sum(notice.pinned for notice in notices) == expected_pinned
    assert notices[0].article_no == first_no
    assert notices[0].posted_on == date(2026, 11, 2)
    assert notices[0].category
    assert notices[0].url == f"{url}?mode=view&articleNo={first_no}"


@pytest.mark.parametrize(
    "html",
    [
        "<html></html>",
        "<ul class='board-list-wrap'></ul>",
        "<ul class='board-list-wrap'><li><dl class='board-list-content-wrap'></dl></li></ul>",
    ],
)
def test_broken_markup_raises(html: str) -> None:
    with pytest.raises(ParseError):
        parse_list(html, "x", "https://example.com/notice.do")


@pytest.mark.parametrize(
    ("source_id", "url", "expected_count", "has_category"),
    [
        ("sw-notice", "https://sw.skku.edu/sw/notice.do", 10, True),
        # 미래차 부트캠프 사업단 게시판은 분류 칸이 없다.
        ("futurecar-notice", "https://swb.skku.edu/futurecar/notice.do", 7, False),
    ],
)
def test_added_boards_2026_11_03(source_id: str, url: str, expected_count: int, has_category: bool) -> None:
    path = Path("tests/fixtures") / f"{source_id.replace('-', '_')}_list_2026-11-03.html"
    notices = parse_list(path.read_text(encoding="utf-8"), source_id, url)
    assert len(notices) == expected_count
    assert all(notice.url.startswith(f"{url}?mode=view&articleNo=") for notice in notices)
    assert bool(notices[0].category) is has_category


def test_view_board_id_variant_uses_a_stable_canonical_url():
    html = Path("tests/fixtures/art_notice_list_2026-11-07.html").read_text(encoding="utf-8")
    notices = parse_list(html, "art-notice", "https://art.skku.edu/art/notice.do")
    assert [n.article_no for n in notices] == ["1422", "1421"]
    assert notices[0].title.startswith("[일반교직]")
    assert notices[0].category == "학사"
    assert notices[0].posted_on.isoformat() == "2026-11-06"
    assert notices[1].pinned is True
    # 요청마다 바뀌는 뒤 6글자는 AAAAAA로 고정하고 불필요한 쪽 번호 매개변수는 뺀다.
    assert notices[0].url == (
        "https://art.skku.edu/art/notice.do?mode=view&viewBoardId=138879"
        "&itemId=B675138A6F559F0BA958AAABCF9D485AAAAAAA"
    )


def test_view_board_id_row_without_a_valid_item_id_is_rejected():
    html = (
        '<ul class="board-list-wrap"><li><dl class="board-list-content-wrap">'
        '<dt class="board-list-content-title">'
        '<a href="?mode=view&amp;viewBoardId=1&amp;itemId=short">제목</a></dt>'
        '<dd class="board-list-content-info">'
        "<ul><li>No.1</li><li>x</li><li>2026-11-06</li></ul></dd></dl></li></ul>"
    )
    with pytest.raises(ParseError):
        parse_list(html, "art-notice", "https://art.skku.edu/art/notice.do")


def test_aiuniv_notice_board_2026_11_12() -> None:
    url = "https://aiuniv.skku.edu/aiuniv/notice.do"
    html = Path("tests/fixtures/aiuniv_notice_list_2026-11-12.html").read_text(encoding="utf-8")
    notices = parse_list(html, "aiuniv-notice", url)
    assert len(notices) == 10
    assert all(notice.url.startswith(f"{url}?mode=view&articleNo=") for notice in notices)


def test_bioconv_notice_list() -> None:
    url = "https://bioconv.skku.edu/bioconv/notice.do"
    html = Path("tests/fixtures/bioconv_notice_list_2026-12-05.html").read_text(encoding="utf-8")
    notices = parse_list(html, "bioconv-notice", url)
    assert len(notices) == 10
    assert notices[0].article_no == "229226"
    assert notices[0].title.startswith("[바이오융합연계전공] 복수전공 학생 모집")
    assert notices[0].category == "채용/모집"
    assert notices[0].posted_on == date(2026, 11, 30)
    assert all(notice.url.startswith(f"{url}?mode=view&articleNo=") for notice in notices)


def test_biomedipharm_notice_list() -> None:
    url = "https://skb.skku.edu/biomedipharm/notice.do"
    html = Path("tests/fixtures/biomedipharm_notice_list_2026-12-05.html").read_text(encoding="utf-8")
    notices = parse_list(html, "biomedipharm-notice", url)
    assert len(notices) == 10
    assert notices[0].title == "학위논문 공개 유예 신청 안내"
    assert notices[0].category == "학사"
    assert notices[0].posted_on == date(2026, 12, 4)
    assert all(notice.url.startswith(f"{url}?mode=view&articleNo=") for notice in notices)


def test_exchange_notice_table() -> None:
    url = "https://www.skku.edu/skku/international/globalComm/international01.do"
    html = Path("tests/fixtures/skku_exchange_notice_list.html").read_text(encoding="utf-8")
    notices = parse_list(html, "skku-exchange-notice", url)
    assert len(notices) == 2
    assert notices[0].title == "2027학년도 2학기 해외파견 교환학생 설명회 자료 게시"
    assert notices[0].url == f"{url}?mode=view&articleNo=141784"
    assert notices[0].posted_on == date(2026, 11, 11)
    assert notices[1].article_no == "141091"
    assert notices[1].posted_on == date(2026, 10, 29)


def test_cscience_notice_board_uses_per_post_number_not_shared_board_id() -> None:
    url = "https://cscience.skku.edu/cscience/notice.do"
    html = Path("tests/fixtures/cscience_notice_list_2026-11-18.html").read_text(encoding="utf-8")
    notices = parse_list(html, "cscience-notice", url)
    assert len(notices) == 10
    assert len({n.article_no for n in notices}) == 10
    assert notices[0].article_no == "822"
    assert notices[0].url.startswith(f"{url}?mode=view&viewBoardId=138879&itemId=CF697A47")


def test_aibootcamp_list_reads_gnuboard_short_dates():
    from skku_notice.parse import _gnuboard_date

    today = date(2026, 11, 21)
    assert _gnuboard_date("18:30", today) == today
    assert _gnuboard_date("26-11-20", today) == date(2026, 11, 20)
    assert _gnuboard_date("2026-11-20", today) == date(2026, 11, 20)
    with pytest.raises(ValueError):
        _gnuboard_date("어제", today)
    html = Path("tests/fixtures/aibootcamp_news_list_2026-11-21.html").read_text(encoding="utf-8")
    notices = parse_list(html.replace("2026-11-20</td>", "09:15</td>", 1), "aibootcamp-news", BOOTCAMP)
    assert len(notices) == 15


TOLLGATE = "https://tollgate.skku.edu/main/board/notice/index.do"
FIXTURES = Path("tests/fixtures")


def test_tollgate_list_uses_fixed_encbbsseq_as_decimal_numbers():
    html = (FIXTURES / "tollgate_notice_list_2026-12-05.html").read_text(encoding="utf-8")
    notices = parse_list(html, "tollgate-notice", TOLLGATE)
    assert len(notices) == 10
    first, regular = notices[0], notices[2]
    assert first.pinned and not regular.pinned
    assert first.title == "2027학년도 현장실습 운영 일정"
    assert first.posted_on == date(2026, 12, 4)
    assert first.article_no == str(int("5678d6272f7092b30e4a8db10fb638ef", 16))
    assert first.url == ("https://tollgate.skku.edu/main/board/notice/view.do"
                         "?encBbsSeq=5678d6272f7092b30e4a8db10fb638ef")
    assert first.category is None  # 대상 "전체"는 분류로 보이지 않는다
    assert notices[4].title == "2026년 겨울학기 '지속가능발전기업협의회[KBCSD]' 현장실습생 모집 안내(~11.22.)"
    assert all(n.article_no.isdecimal() for n in notices)
    assert len({n.article_no for n in notices}) == 10


def test_tollgate_list_rejects_rows_without_a_fixed_sequence():
    html = (FIXTURES / "tollgate_notice_list_2026-12-05.html").read_text(encoding="utf-8")
    with pytest.raises(ParseError):
        parse_list(html.replace("index.board.view('e6f3614ddc6d9b3be27a7c7c7c1588f8')",
                                "index.board.view('../evil')"), "tollgate-notice", TOLLGATE)
    with pytest.raises(ParseError):
        parse_list("<html><body></body></html>", "tollgate-notice", TOLLGATE)


def test_tollgate_detail_reads_body_images_and_only_its_download_links():
    url = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=e0554e5ebe7a4c17652eaa9aaac237e1"
    html = (FIXTURES / "tollgate_notice_view_2026-12-05.html").read_text(encoding="utf-8")
    fake = "https://evil.example/download.do?fileSn=f74c99b53914565a341440dcf2d71fd4"
    html = html.replace("</ul></div></div><form",
                        f'<li><a href="{fake}">위장.pdf</a></li>'
                        '<li><a href="/download.do?fileSn=x&amp;other=1">이상.pdf</a></li>'
                        '</ul></div></div><form', 1)
    detail = parse_detail(html, url)
    assert "국립생물자원관" in detail.body_text
    assert "조회수" not in detail.body_text and "목록" not in detail.body_text
    assert detail.images == ("https://tollgate.skku.edu/download.do?fileSn=98bd0b3b4bc1eaa98ec94198254b82bc",)
    files = "https://tollgate.skku.edu/download.do?fileSn="
    assert detail.attachments == (
        ("붙임 1.hwpx", files + "f74c99b53914565a341440dcf2d71fd4", "HWPX", None),
        ("붙임 2.jpg", files + "98bd0b3b4bc1eaa98ec94198254b82bc", "JPG", None),
    )
    assert "<img" in detail.body_html and "<script" not in detail.body_html


def test_tollgate_body_keeps_only_its_download_images():
    url = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=e0554e5ebe7a4c17652eaa9aaac237e1"
    html = (FIXTURES / "tollgate_notice_view_2026-12-05.html").read_text(encoding="utf-8")
    extra = ('<img src="/common/upload/other.png"><img src="/download.do?fileSn=zz">'
             '<img src="https://tollgate.skku.edu./common/x.png">')
    html = html.replace('<div class="txt_wrap">', '<div class="txt_wrap">' + extra, 1)
    detail = parse_detail(html, url)
    assert detail.images == ("https://tollgate.skku.edu/download.do?fileSn=98bd0b3b4bc1eaa98ec94198254b82bc",)
    assert "other.png" not in detail.body_html and "fileSn=zz" not in detail.body_html
    assert "x.png" not in detail.body_html


def test_tollgate_keeps_pasted_data_images_for_display_and_ocr():
    import base64

    url = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=5678d6272f7092b30e4a8db10fb638ef"
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n1234").decode()
    html = ('<div class="v_wrap"><div class="txt_wrap">'
            f'<p><img src="data:image/png;base64,{png[:8]}\n{png[8:]}"></p>'
            '<img src="data:image/svg+xml;base64,PHN2Zz4=">'
            '<a href="data:text/html;base64,PHNjcmlwdD4=">x</a></div></div>')
    detail = parse_detail(html, url)
    data = f"data:image/png;base64,{png}"
    assert detail.images == (tollgate.embedded_ref(url, data),)
    assert f'<img src="{data}">' in detail.body_html
    assert "svg" not in detail.body_html and "data:text" not in detail.body_html
    # 다른 게시판 본문의 data: 그림은 예전처럼 버린다.
    other = parse_detail(html.replace('class="v_wrap"', 'class="board-view-content-wrap"'),
                         "https://www.skku.edu/skku/notice.do?mode=view&articleNo=1")
    assert "data:" not in other.body_html and other.images == ()


def test_tollgate_data_images_dedupe_check_their_format_and_restore_only_real_images():
    import base64

    url = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=5678d6272f7092b30e4a8db10fb638ef"
    png = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n1234").decode()
    gif = "data:image/gif;base64," + base64.b64encode(b"GIF89a12345678").decode()
    bmp_as_png = "data:image/png;base64," + base64.b64encode(b"BM" + b"0" * 30).decode()
    text = "https://tollgate.skku.edu/__embedded__/1"
    html = ('<div class="v_wrap"><div class="txt_wrap">'
            f'<p>src="{text}"</p><img src="{png}"><img src="{png}"><img src="{bmp_as_png}"><img src="{gif}">'
            '</div></div>')
    detail = parse_detail(html, url)
    assert detail.images == (tollgate.embedded_ref(url, png), tollgate.embedded_ref(url, gif))
    assert detail.body_html.count(png) == 2 and gif in detail.body_html and "BM" not in detail.body_html
    assert text in detail.body_html  # 본문 글자 속 비슷한 주소는 그대로 둔다
    assert tollgate_embedded_image(html, tollgate.data_image_hash(gif)) == b"GIF89a12345678"
    assert tollgate_embedded_image(html, "0" * 16) is None


def test_tollgate_data_images_over_the_total_limit_are_neither_shown_nor_ocr_candidates(monkeypatch):
    import base64

    url = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=5678d6272f7092b30e4a8db10fb638ef"
    head = b"\x89PNG\r\n\x1a\n"
    images = ["data:image/png;base64," + base64.b64encode(head + bytes([n]) * 60).decode() for n in range(3)]
    monkeypatch.setattr(tollgate, "DATA_IMAGES_TOTAL_CHARS", len(images[0]) + 5)
    tags = "".join(f'<img src="{d}">' for d in images)
    html = f'<div class="v_wrap"><div class="txt_wrap">{tags}</div></div>'
    detail = parse_detail(html, url)
    assert detail.images == (tollgate.embedded_ref(url, images[0]),)
    assert images[0] in detail.body_html
    assert images[1] not in detail.body_html and images[2] not in detail.body_html


def test_tollgate_repeated_data_image_does_not_grow_the_body_past_the_limit(monkeypatch):
    import base64

    url = "https://tollgate.skku.edu/main/board/notice/view.do?encBbsSeq=5678d6272f7092b30e4a8db10fb638ef"
    data = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 60).decode()
    monkeypatch.setattr(tollgate, "DATA_IMAGES_TOTAL_CHARS", len(data) * 2)
    html = '<div class="v_wrap"><div class="txt_wrap">' + f'<img src="{data}">' * 5 + "</div></div>"
    assert parse_detail(html, url).body_html.count(data) == 2


STARTUP = "https://skkustartup.kr/notice_s"
STARTUP_IMAGE = (
    "https://skkustartup-s3.s3.ap-northeast-2.amazonaws.com/files/attach/images/"
    "19256/550/055/10f1125300c44ff3674e2746eaeaf96f.png"
)


def test_startup_list_deduplicates_pins_and_preserves_date_and_status():
    html = Path("tests/fixtures/startup_notice_list_2026-12-21.html").read_text(encoding="utf-8")
    notices = parse_list(html, "startup-notice", STARTUP)
    pinned, regular = notices[:2]
    assert len(notices) == len({n.article_no for n in notices}) == 20
    assert (pinned.article_no, pinned.url, pinned.posted_on, pinned.pinned) == (
        "55518", f"{STARTUP}/55518", date(2026, 12, 11), True,
    )
    assert pinned.title == "[2026 SKKU Startup School 참가자 모집 안내]"
    assert pinned.category == "진행중"
    assert regular.category == "종료" and not regular.pinned
    page = "https://skkustartup.kr/index.php?mid=notice_s&page=2"
    assert parse_list(html, "startup-notice", page) == notices


@pytest.mark.parametrize("article", [
    "http://skkustartup.kr/notice_s/55518",
    "https://skkustartup.kr.evil.example/notice_s/55518",
    "https://skkustartup.kr:443/notice_s/55518",
    "https://skkustartup.kr/news/55518",
    f"{STARTUP}/55518?mid=news",
    f"{STARTUP}/abc",
])
def test_startup_list_and_detail_reject_invalid_article_urls(article):
    html = Path("tests/fixtures/startup_notice_list_2026-12-21.html").read_text(encoding="utf-8")
    with pytest.raises(ParseError, match="valid article URL"):
        parse_list(html.replace(f"{STARTUP}/55518", article, 1), "startup-notice", STARTUP)
    detail = Path("tests/fixtures/startup_notice_detail_2026-12-21.html").read_text(encoding="utf-8")
    with pytest.raises(ParseError, match="invalid Startup article URL"):
        parse_detail(detail, article)


def test_startup_detail_reads_xpressengine_text_and_only_approved_images():
    html = Path("tests/fixtures/startup_notice_detail_2026-12-21.html").read_text(encoding="utf-8")
    article = f"{STARTUP}/55518"
    detail = parse_detail(html, article)
    assert "Startup School" in detail.body_text
    assert detail.images == (STARTUP_IMAGE,)
    assert STARTUP_IMAGE in detail.body_html
    for bad in (STARTUP_IMAGE.replace("amazonaws.com/", "amazonaws.com.evil.example/"),
                STARTUP_IMAGE.replace("https:", "http:"),
                STARTUP_IMAGE.replace("/files/attach/", "/files/archive/"),
                STARTUP_IMAGE.replace("/images/", "/../"),
                "https://www.skku.edu/poster.png"):
        rejected = parse_detail(html.replace(STARTUP_IMAGE, bad), article)
        assert not rejected.images and "<img" not in rejected.body_html
