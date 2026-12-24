# 출처: https://github.com/tsungmnli/skku-notice-api/blob/main/app/crawler/parser.py
"""Parse one SKKU CMS list page without network access."""

import base64
import re
import secrets
from dataclasses import dataclass
from datetime import date, datetime
from html import escape, unescape
from urllib.parse import parse_qs, urljoin, urlsplit
from zoneinfo import ZoneInfo

import nh3
from selectolax.lexbor import LexborHTMLParser, LexborNode

from skku_notice import aibootcamp, med, pharm, ssu, startup, tollgate
from skku_notice.model import Notice

ROW_SELECTOR = "ul.board-list-wrap > li"
TITLE_SELECTOR = "dt.board-list-content-title"
LINK_SELECTOR = "a[href]"
CATEGORY_SELECTOR = ".c-board-list-category"
INFO_SELECTOR = "dd.board-list-content-info li"
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
NO_RE = re.compile(r"No\.\s*(\d+)")
ITEM_ID_RE = re.compile(r"[0-9A-F]{32}[A-Z0-9]{6}")
DETAIL_SELECTORS = ("dl.board-write-box dd", ".board-view-content-wrap")
ATTACHMENT_SELECTOR = ".filedown_list a[href*='mode=download'], .board-view-box a[href*='mode=download']"
BLOCK_TAGS = {"p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "br"}
HTML_TAGS = {"p", "br", "strong", "b", "em", "i", "u", "ul", "ol", "li", "table", "thead",
             "tbody", "tr", "th", "td", "a", "img", "h1", "h2", "h3", "h4", "blockquote",
             "hr", "span", "div"}
HTML_ATTRIBUTES = {"a": {"href"}, "img": {"src", "alt"},
                   "td": {"colspan", "rowspan"}, "th": {"colspan", "rowspan"}}
URL_RE = re.compile(r"https?://[^\s<>\"']+")
SIZE_RE = re.compile(r"\b\d+(?:\.\d+)?\s*(?:[KMGT]?B|바이트)\b", re.I)


@dataclass(frozen=True)
class Detail:
    body_text: str
    attachments: tuple[tuple[str, str, str, str | None], ...]
    images: tuple[str, ...]
    body_html: str = ""


class ParseError(ValueError):
    """The board list has unexpected markup or missing required data."""


def _clean(node: LexborNode) -> str:
    return " ".join(node.text(separator=" ").replace("\ufeff", "").replace("\u200b", "").split())


def _parse_row(row: LexborNode, source_id: str, board_url: str) -> Notice:
    title_node = row.css_first(TITLE_SELECTOR)
    link = title_node.css_first(LINK_SELECTOR) if title_node else None
    if link is None:
        raise ParseError("row without title link")
    href = link.attributes.get("href", "")
    query = parse_qs(urlsplit(urljoin(board_url, href)).query)
    article_no = query.get("articleNo", [""])[0]
    title = _clean(link)
    view_url = None
    if med.is_list(urlsplit(board_url)):
        article_no = med.article_no(urlsplit(urljoin(board_url, href)), from_list=True) or ""
        if re.search(r"[\x00-\x20\x7f]", href):
            article_no = ""
        view_url = med.article_url(article_no)
    elif not article_no and query.get("viewBoardId"):
        # 일부 단과대·학과 사이트는 articleNo 대신 viewBoardId와 itemId를 쓴다. itemId의 앞 32자리가 고정이고
        # 뒤 6글자는 요청마다 바뀌지만 서버는 앞부분만 확인하므로, 주소가 흔들리지 않게 뒤를 고정해 저장한다.
        # viewBoardId는 분류(게시판) 번호라 여러 글이 같은 값을 가진다. 목록의 "No.N"이 글마다 다른 번호다.
        board_id = query["viewBoardId"][0]
        article_no = board_id
        item = query.get("itemId", [""])[0]
        info_nodes = row.css(INFO_SELECTOR)
        numbered = NO_RE.search(_clean(info_nodes[0])) if info_nodes else None
        if numbered:
            article_no = numbered.group(1)
        if not ITEM_ID_RE.fullmatch(item):
            raise ParseError("row without a usable itemId")
        view_url = f"{board_url.split('?', 1)[0]}?mode=view&viewBoardId={board_id}&itemId={item[:32]}AAAAAA"
    if not article_no.isdecimal() or not title:
        raise ParseError("row without articleNo or title")
    info = row.css(INFO_SELECTOR)
    if len(info) < 3:
        raise ParseError(f"article {article_no}: missing date column")
    date_text = _clean(info[2])
    found = DATE_RE.search(date_text)
    if not found:
        raise ParseError(f"article {article_no}: invalid date {date_text!r}")
    try:
        posted_on = date.fromisoformat(found.group())
    except ValueError as exc:
        raise ParseError(f"article {article_no}: invalid date {date_text!r}") from exc
    category_node = title_node.css_first(CATEGORY_SELECTOR)
    category = _clean(category_node).strip("[] ") if category_node else None
    pinned = "board-list-content-top" in title_node.attributes.get("class", "").split()
    base = board_url.split("?", 1)[0]
    return Notice(
        source_id, article_no, title, category,
        view_url or f"{base}?mode=view&articleNo={article_no}", posted_on, pinned,
    )


def parse_list(html: str, source_id: str, board_url: str) -> list[Notice]:
    tree = LexborHTMLParser(html)
    if source_id == "startup-notice" or startup.related(urlsplit(board_url)):
        if not startup.is_list(board_url):
            raise ParseError("invalid Startup list URL")
        return _parse_startup_list(tree, source_id)
    if source_id == "ssu-notice" or ssu.is_origin(urlsplit(board_url)):
        if not ssu.is_list(board_url):
            raise ParseError("invalid SSU list URL")
        return _parse_ssu_list(tree, source_id)
    if aibootcamp.is_list(urlsplit(board_url)):
        return _parse_gnuboard_list(tree, source_id, board_url)
    if pharm.is_list(urlsplit(board_url)):
        return _parse_gnuboard_list(tree, source_id, board_url, pharmacy=True)
    if tollgate.is_list(urlsplit(board_url)):
        return _parse_tollgate_list(tree, source_id)
    if tree.css_first("ul.board-list-wrap") is None:
        table = tree.css_first("table.board_list")
        if table is not None:
            notices = []
            for row in table.css("tbody tr"):
                cells = row.css("td")
                link = cells[1].css_first("a[href]") if len(cells) >= 3 else None
                if link is None:
                    raise ParseError("table row without title link or date")
                query = parse_qs(urlsplit(urljoin(board_url, link.attributes.get("href", ""))).query)
                article_no = query.get("articleNo", [""])[0]
                title = _clean(link)
                found = DATE_RE.search(_clean(cells[2]))
                if not article_no.isdecimal() or not title or not found:
                    raise ParseError("table row without articleNo, title or date")
                try:
                    posted_on = date.fromisoformat(found.group())
                except ValueError as exc:
                    raise ParseError("table row with invalid date") from exc
                base = board_url.split("?", 1)[0]
                notices.append(Notice(source_id, article_no, title, None,
                                      f"{base}?mode=view&articleNo={article_no}", posted_on,
                                      "공지" in _clean(cells[0])))
            if not notices:
                raise ParseError("board table has no articles")
            return notices
        raise ParseError("ul.board-list-wrap not found")
    rows = [row for row in tree.css(ROW_SELECTOR) if row.css_first("dl.board-list-content-wrap")]
    if not rows:
        raise ParseError("board list has no articles")
    return [_parse_row(row, source_id, board_url) for row in rows]


def _parse_startup_list(tree: LexborHTMLParser, source_id: str) -> list[Notice]:
    notices: dict[str, Notice] = {}
    for row in tree.css("table.list_table.notice_list tbody tr"):
        cells = row.css("td")
        click = re.fullmatch(r"""location\.href\s*=\s*([`'"])(.*?)\1;?""", row.attrs.get("onclick") or "")
        url = click[2] if click else ""
        number = startup.article_no(url)
        if len(cells) != 3 or number is None:
            raise ParseError("Startup row without valid article URL or cells")
        status = cells[1].css_first("span.board_category_text")
        category = _clean(status) if status is not None else None
        if status is not None:
            status.decompose()
        title = _clean(cells[1])
        if not title:
            raise ParseError("Startup row without title")
        try:
            posted_on = date.fromisoformat(_clean(cells[2]).replace(".", "-"))
        except ValueError as exc:
            raise ParseError("Startup row with invalid date") from exc
        pinned = _clean(cells[0]) == "공지"
        if pinned or number not in notices:
            notices[number] = Notice(source_id, number, title, category or None, url, posted_on, pinned)
    if not notices:
        raise ParseError("Startup list has no articles")
    return list(notices.values())


def _parse_ssu_list(tree: LexborHTMLParser, source_id: str) -> list[Notice]:
    """반도체특성화대학 공지(OxBBS): 번호 칸은 순번이라 글마다 고정인 BID를 번호로 쓴다."""
    notices: dict[str, Notice] = {}
    for row in tree.css("table.ox_tbl_list tbody tr"):
        link = row.css_first("td.tit a[href]")
        date_node = row.css_first("td.dt")
        if link is None or date_node is None:
            raise ParseError("SSU row without title link or date")
        url = urljoin(ssu.LIST_URL, link.attributes.get("href") or "")
        number = ssu.article_no(url)
        # 보이는 글자는 ".."으로 잘리므로 title 속성의 전체 제목을 쓴다.
        title = " ".join((link.attributes.get("title") or "").split()) or _clean(link)
        if number is None or not title:
            raise ParseError("SSU row without valid article URL or title")
        try:
            posted_on = date.fromisoformat(_clean(date_node))
        except ValueError as exc:
            raise ParseError("SSU row with invalid date") from exc
        pinned = row.css_first("td.num img") is not None
        if pinned or number not in notices:
            notices[number] = Notice(source_id, number, title, None, url, posted_on, pinned)
    if not notices:
        raise ParseError("SSU list has no articles")
    return list(notices.values())


def _gnuboard_date(text: str, today: date | None = None) -> date:
    """그누보드 목록 날짜. 기본 스킨은 오늘 글을 시각(18:30), 지난 글을 두 자리 연도(26-11-20)로 쓴다."""
    today = today or datetime.now(ZoneInfo("Asia/Seoul")).date()
    if re.fullmatch(r"[0-9]{1,2}:[0-9]{2}", text):
        return today
    if re.fullmatch(r"[0-9]{2}-[0-9]{2}-[0-9]{2}", text):
        return date.fromisoformat(f"20{text}")
    return date.fromisoformat(text)


def _parse_gnuboard_list(tree: LexborHTMLParser, source_id: str, board_url: str,
                         *, pharmacy: bool = False) -> list[Notice]:
    notices = []
    for row in tree.css("#board_list > li" if pharmacy else "#bo_list tbody tr"):
        link = row.css_first("a[href]" if pharmacy else ".bo_tit a[href]")
        date_node = row.css_first(".time" if pharmacy else ".td_datetime")
        if link is None or date_node is None:
            raise ParseError("Gnuboard row without title link or date")
        url = urljoin(board_url, link.attributes["href"])
        number = (pharm.article_no(urlsplit(url)) if pharmacy
                  else aibootcamp.article_no(urlsplit(url), from_list=True))
        title_node = link.css_first("h2") if pharmacy else link
        if pharmacy and title_node:
            for badge in title_node.css(".category"):
                badge.decompose()
        title = _clean(title_node) if title_node else ""
        if not number or not title:
            raise ParseError("Gnuboard row without article number or title")
        try:
            posted_on = _gnuboard_date(_clean(date_node))
        except ValueError as exc:
            raise ParseError("Gnuboard row with invalid date") from exc
        pinned = ("notice" if pharmacy else "bo_notice") in row.attributes.get("class", "").split()
        canonical_url = pharm.article_url(number) if pharmacy else f"{aibootcamp.ORIGIN}/news/{number}"
        notices.append(Notice(source_id, number, title, None, canonical_url, posted_on, pinned))
    if not notices:
        raise ParseError("Gnuboard list has no articles")
    return notices


def _parse_tollgate_list(tree: LexborHTMLParser, source_id: str) -> list[Notice]:
    """현장실습지원센터 공지: 표의 번호 칸은 순번이라(지우면 밀린다) 글마다 고정인 encBbsSeq를 번호로 쓴다."""
    notices = []
    for row in tree.css(".table_type02 table tbody tr"):
        cells = row.css("td")
        link = cells[1].css_first("a[onclick]") if len(cells) >= 5 else None
        found = tollgate.VIEW_CALL.search(link.attributes.get("onclick") or "") if link else None
        title = _clean(link) if link else ""
        date_found = DATE_RE.fullmatch(_clean(cells[4])) if len(cells) >= 5 else None
        if not found or not title or not date_found:
            raise ParseError("tollgate row without encBbsSeq, title or date")
        try:
            posted_on = date.fromisoformat(date_found.group())
        except ValueError as exc:
            raise ParseError("tollgate row with invalid date") from exc
        target = _clean(cells[2])
        seq = found.group(1)
        notices.append(Notice(source_id, tollgate.article_no(seq), title,
                              None if target in {"", "전체"} else target,
                              tollgate.view_url(seq), posted_on, cells[0].css_first(".emp") is not None))
    if not notices:
        raise ParseError("tollgate board has no articles")
    return notices


def _body(node: LexborNode) -> str:
    if node.tag in {"script", "style"}:
        return ""
    if node.tag == "-text":
        return node.text().replace("\ufeff", "").replace("\u200b", "").replace("\xa0", " ")
    parts = []
    child = node.child
    while child:
        parts.append(_body(child))
        child = child.next
    value = "".join(parts)
    if node.tag in BLOCK_TAGS:
        value += "\n"
    return value


def _image_url(src: str, base_url: str) -> str | None:
    url = urljoin(base_url, src.strip())
    parsed = urlsplit(url)
    path = parsed.path.lower()
    if (parsed.scheme not in {"http", "https"}
            or ((aibootcamp.is_origin(urlsplit(base_url)) or parsed.hostname == aibootcamp.HOST)
                and not aibootcamp.is_image(parsed))
            or ((startup.article_no(base_url) or startup.related(parsed)) and not startup.is_image(src))
            or ((med.is_origin(urlsplit(base_url)) or med.HOST in parsed.netloc.lower())
                and not med.is_image(parsed))
            or ((pharm.is_origin(urlsplit(base_url)) or pharm.HOST in parsed.netloc.lower())
                and not pharm.is_image(parsed))
            or ((parsed.hostname or "").rstrip(".") == tollgate.HOST and not tollgate.is_file(parsed))
            or re.search(r"/_res/[^/]+/img/common/", path)
            or re.search(r"(?:^|[/_-])(?:sns|icon|ico)(?:[/_.-]|$)", path)):
        return None
    return url


def _pre_html(value: str) -> str:
    lines = value.splitlines()
    parts = []
    listing = False
    for line in lines:
        stripped = line.strip()
        if not stripped:
            if listing:
                parts.append("</ul>")
                listing = False
            continue
        is_list = stripped.startswith("- ")
        if is_list and not listing:
            parts.append("<ul>")
            listing = True
        elif not is_list and listing:
            parts.append("</ul>")
            listing = False
        content = stripped[2:] if is_list else stripped
        cursor = 0
        linked_parts = []
        for match in URL_RE.finditer(content):
            linked_parts.append(escape(content[cursor:match.start()]))
            linked_parts.append(f'<a href="{escape(match.group(), quote=True)}">{escape(match.group())}</a>')
            cursor = match.end()
        linked_parts.append(escape(content[cursor:]))
        linked = "".join(linked_parts)
        parts.append(f"<li>{linked}</li>" if is_list else f"<p>{linked}</p>")
    if listing:
        parts.append("</ul>")
    return "".join(parts)


def _html_body(body: LexborNode, base_url: str) -> str:
    markup = re.sub(r"<pre\b[^>]*>(.*?)</pre>",
                    lambda match: _pre_html(unescape(match.group(1))), body.html, flags=re.I | re.S)
    fragment = LexborHTMLParser(markup)
    # 톨게이트 본문의 data: 그림은 nh3가 지우므로 자리표 주소로 바꿔 두었다가
    # 정제 뒤 그림 태그에서만 되돌린다.
    # 자리표에는 호출마다 새 난수를 넣어 본문 글자와 겹치지 않게 한다. 한 글에 싣는 합계에도 상한을 둔다.
    embedded: list[str] = []
    keep_data = tollgate.is_view(urlsplit(base_url))
    kept = {tollgate.data_image_hash(data) for data in tollgate.kept_data_images(
        [node.attrs.get("src", "") for node in fragment.css("img[src]")])} if keep_data else set()
    marker = f"{tollgate.ORIGIN}/__embedded__/{secrets.token_hex(8)}/"
    for node in fragment.css("a[href], img[src]"):
        attr = "href" if node.tag == "a" else "src"
        raw = node.attrs.get(attr, "").strip()
        data = tollgate.data_image(raw) if keep_data and node.tag == "img" else None
        if data and tollgate.data_image_hash(data) in kept:
            if sum(map(len, embedded)) + len(data) > tollgate.DATA_IMAGES_TOTAL_CHARS:
                node.decompose()  # 같은 그림을 여러 번 붙여도 본문 합계 상한을 넘기지 않는다.
                continue
            embedded.append(data)
            node.attrs[attr] = f"{marker}{len(embedded)}"
            continue
        url = urljoin(base_url, raw)
        parsed = urlsplit(url)
        bootcamp_link = node.tag == "a" and aibootcamp.HOST in parsed.netloc.lower()
        medical_link = node.tag == "a" and med.HOST in parsed.netloc.lower()
        startup_link = node.tag == "a" and startup.related(parsed)
        pharmacy_link = node.tag == "a" and pharm.HOST in parsed.netloc.lower()
        if (parsed.scheme not in {"http", "https", "mailto"}
                or (node.tag == "img" and _image_url(raw, base_url) is None)
                or (startup_link and not startup.article_no(raw if urlsplit(raw).scheme else url))
                or (medical_link and not med.article_no(parsed))
                or (pharmacy_link and not pharm.article_no(parsed))
                or (bootcamp_link and not aibootcamp.article_no(parsed))):
            if node.tag == "img":
                node.decompose()
            else:
                del node.attrs[attr]
            continue
        node.attrs[attr] = url
    result = nh3.clean(fragment.body.html if fragment.body else fragment.html,
                       tags=HTML_TAGS, attributes=HTML_ATTRIBUTES,
                       url_schemes={"http", "https", "mailto"}, clean_content_tags={"script", "style"},
                       link_rel=None)
    if embedded:
        result = re.sub(r'(<img\b[^>]*\bsrc=")' + re.escape(marker) + r'([0-9]+)(")',
                        lambda m: m.group(1) + embedded[int(m.group(2)) - 1] + m.group(3), result)
    return re.sub(r"<p>\s*(?:&nbsp;|<br\s*/?>)*\s*</p>", "", result, flags=re.I).strip()


def _unwrap_encoded_editor(body: LexborNode) -> LexborNode:
    """Some SKKU notices put a serialized Froala document inside an escaped pre element."""
    def replace_pre(match: re.Match) -> str:
        content = match.group(1).strip()
        decoded = unescape(content)
        if not (re.match(r'''^<div\s+class=["']fr-view["']\s*>''', decoded, re.I)
                and re.search(r"</div>\s*$", decoded, re.I)):
            return match.group(0)
        return decoded

    markup = re.sub(r"<pre\b[^>]*>(.*?)</pre>", replace_pre, body.html, flags=re.I | re.S)
    return LexborHTMLParser(markup).css_first(body.tag) or body


def _is_ssu_attachment(url: str, number: str) -> bool:
    parsed = urlsplit(url)
    fields = parse_qs(parsed.query)
    return (parsed.scheme == "https" and ssu.is_origin(parsed) and parsed.path == "/index.php"
            and fields.get("cmd") == ["download"] and fields.get("BID") == [number])


def parse_detail(html: str, base_url: str) -> Detail:
    tree = LexborHTMLParser(html)
    number = aibootcamp.article_no(urlsplit(base_url))
    pharmacy_number = pharm.article_no(urlsplit(base_url))
    tollgate_view = tollgate.is_view(urlsplit(base_url))
    startup_number = startup.article_no(base_url)
    if startup.related(urlsplit(base_url)) and startup_number is None:
        raise ParseError("invalid Startup article URL")
    ssu_number = ssu.article_no(base_url)
    if ssu.is_origin(urlsplit(base_url)) and ssu_number is None:
        raise ParseError("invalid SSU article URL")
    selectors = (("article.notice_detail_content .content .xe_content",) if startup_number
                 else ("#bo_v_con",) if number or pharmacy_number
                 else (".bbs_view .note",) if ssu_number
                 else (".v_wrap .txt_wrap",) if tollgate_view else DETAIL_SELECTORS)
    body = next((tree.css_first(selector) for selector in selectors if tree.css_first(selector)), None)
    if body is None:
        raise ParseError("detail body not found")
    body = _unwrap_encoded_editor(body)
    if med.article_no(urlsplit(base_url)):
        for metadata in body.css("title, meta, style, script"):
            metadata.decompose()
    raw = _body(body).replace("\r\n", "\n").replace("\r", "\n")
    lines = [" ".join(line.split()) for line in raw.split("\n")]
    cleaned = []
    for line in lines:
        if line or (cleaned and cleaned[-1]):
            cleaned.append(line)
    text = "\n".join(cleaned).strip()
    attachments = tuple(
        (_clean(link), urljoin(base_url, link.attributes["href"]),
         _clean(link).rsplit(".", 1)[-1].upper() if "." in _clean(link) else "",
         (size.group().replace(" ", "") if (size := SIZE_RE.search(_clean(link.parent))) else None))
        for link in tree.css(ATTACHMENT_SELECTOR)
        if _clean(link)
    )
    image_nodes = body.css("img[src]")
    if startup_number:
        attachments = ()
    if ssu_number:
        attachments = tuple(
            (_clean(link), url, _clean(link).rsplit(".", 1)[-1].upper() if "." in _clean(link) else "",
             (size.group().replace(" ", "") if (size := SIZE_RE.search(_clean(link.parent))) else None))
            for link in tree.css(".bbs_view .file a[href]")
            if _clean(link)
            and _is_ssu_attachment(url := urljoin(base_url, link.attributes["href"]), ssu_number)
        )
    if pharmacy_number:
        # Keep downloads in the original page; never collect GnuBoard download endpoints.
        attachments = tuple(
            (_clean(link), pharm.article_url(pharmacy_number), _clean(link).rsplit(".", 1)[-1].upper(), None)
            for link in tree.css("#bo_view .bo_file a[href]")
            if _clean(link)
            and pharm.is_attachment(urlsplit(urljoin(base_url, link.attributes["href"])), pharmacy_number)
        )
        image_nodes = [*tree.css("#bo_v_img img[src]"), *image_nodes]
    if tollgate_view:
        attachments = tuple(
            (_clean(link), url, _clean(link).rsplit(".", 1)[-1].upper() if "." in _clean(link) else "", None)
            for link in tree.css(".v_wrap .att_wrap a[href]")
            if _clean(link)
            and tollgate.is_file(urlsplit(url := urljoin(base_url, link.attributes["href"].strip())))
        )
    if number:
        # GnuBoard downloads require a page visit and a fresh nonce in the reader's session.
        attachments = tuple(
            (_clean(name), f"{base_url}#bo_v_file", _clean(name).rsplit(".", 1)[-1].upper(),
             match.group(1) if (match := re.search(r"\(([0-9.]+[KMGT]?)\)$", _clean(link), re.I)) else None)
            for link in tree.css("#bo_v_file a[href]")
            if (name := link.css_first("strong")) and _clean(name)
            and aibootcamp.is_attachment(urlsplit(urljoin(base_url, link.attributes["href"])), number)
        )
        image_nodes = [*tree.css("#bo_v_img img[src]"), *image_nodes]
    images = []
    kept = {tollgate.data_image_hash(data) for data in tollgate.kept_data_images(
        [image.attributes.get("src") or "" for image in image_nodes])} if tollgate_view else set()
    for image in image_nodes:
        src = image.attributes["src"].strip()
        if not src:
            continue
        if tollgate_view and (data := tollgate.data_image(src)):
            ref = tollgate.embedded_ref(base_url, data)
            if tollgate.data_image_hash(data) in kept and ref not in images:
                images.append(ref)
            if len(images) == 10:
                break
            continue
        url = _image_url(src, base_url)
        if url is None or url in images:
            continue
        images.append(url)
        if len(images) == 10:
            break
    return Detail(text, attachments, tuple(images), _html_body(body, base_url))


def parse_external_fragment(markup: str, base_url: str) -> Detail:
    """Parse a public external posting using the same HTML and URL sanitization as school notices."""
    body = LexborHTMLParser(markup).body
    if body is None:
        raise ParseError("external detail body not found")
    text = "\n".join(" ".join(line.split()) for line in _body(body).splitlines()).strip()
    images = []
    for image in body.css("img[src]"):
        url = _image_url(image.attributes["src"], base_url)
        if url and url not in images:
            images.append(url)
            if len(images) == 10:
                break
    cleaned = _html_body(body, base_url)
    if not text and not images:
        raise ParseError("external detail body empty")
    return Detail(text, (), tuple(images), cleaned)


def tollgate_embedded_image(html: str, digest: str) -> bytes | None:
    """톨게이트 원문 쪽 본문에서 내용 해시가 digest인 data: 그림의 바이트(없거나 바뀌었으면 None)."""
    body = LexborHTMLParser(html).css_first(".v_wrap .txt_wrap")
    if body is None:
        return None
    for image in _unwrap_encoded_editor(body).css("img[src]"):
        data = tollgate.data_image(image.attributes.get("src") or "")
        if data and tollgate.data_image_hash(data) == digest:
            return base64.b64decode(data.split(",", 1)[1], validate=True)
    return None
