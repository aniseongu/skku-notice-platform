"""URL policy for the public notice board of the SKKU field practice center (tollgate.skku.edu).

The board links articles through a form post with a 32-hex `encBbsSeq`. A plain GET of `view.do` with the same
value returns the same public page, so that address is stored. The app and the database need a numeric article
number, so the hex value is stored as its decimal integer; the conversion is exact in both directions.
"""

import re
from urllib.parse import SplitResult, parse_qs

HOST = "tollgate.skku.edu"
ORIGIN = f"https://{HOST}"
LIST_PATH = "/main/board/notice/index.do"
VIEW_PATH = "/main/board/notice/view.do"
SEQ = re.compile(r"[0-9a-f]{32}")
VIEW_CALL = re.compile(r"index\.board\.view\(\s*'([0-9a-f]{32})'\s*\)")
FILE = re.compile(r"/download\.do")


def is_origin(url: SplitResult) -> bool:
    return url.scheme == "https" and url.netloc.lower() == HOST


def is_list(url: SplitResult) -> bool:
    return is_origin(url) and url.path == LIST_PATH and not url.fragment


def article_no(seq: str) -> str:
    if not SEQ.fullmatch(seq):
        raise ValueError("invalid encBbsSeq")
    return str(int(seq, 16))


def view_url(seq: str) -> str:
    if not SEQ.fullmatch(seq):
        raise ValueError("invalid encBbsSeq")
    return f"{ORIGIN}{VIEW_PATH}?encBbsSeq={seq}"


def is_view(url: SplitResult) -> bool:
    if not is_origin(url) or url.path != VIEW_PATH or url.fragment:
        return False
    fields = parse_qs(url.query, keep_blank_values=True)
    values = fields.get("encBbsSeq", [])
    return set(fields) == {"encBbsSeq"} and len(values) == 1 and bool(SEQ.fullmatch(values[0]))


def is_file(url: SplitResult) -> bool:
    if not is_origin(url) or not FILE.fullmatch(url.path) or url.fragment:
        return False
    fields = parse_qs(url.query, keep_blank_values=True)
    values = fields.get("fileSn", [])
    return set(fields) == {"fileSn"} and len(values) == 1 and bool(SEQ.fullmatch(values[0]))


# 편집기에 붙여 넣은 그림은 파일 주소 없이 본문에 data: 주소로 들어 있다(2026-12-05 운영 일정 글).
# 래스터 그림만, base64만 받는다. 너무 큰 그림은 본문에 싣지 않는다(DB·화면 부담).
DATA_IMAGE = re.compile(r"data:image/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})")
DATA_IMAGE_MAX_CHARS = 4 * 1024 * 1024
EMBEDDED = re.compile(r"embedded-image-([1-9][0-9]?)")


def data_image(src: str) -> str | None:
    """정상적인 data: 그림이면 공백을 뺀 주소를, 아니면 None."""
    compact = re.sub(r"\s+", "", src or "")
    match = DATA_IMAGE.fullmatch(compact)
    if not match or len(compact) > DATA_IMAGE_MAX_CHARS or len(match.group(2)) % 4:
        return None
    return compact


def embedded_ref(view: str, number: int) -> str:
    """OCR이 원문 쪽을 다시 읽어 number번째 data: 그림을 찾게 하는 내부 주소."""
    return f"{view}#embedded-image-{number}"


def is_embedded(url: SplitResult) -> bool:
    return bool(EMBEDDED.fullmatch(url.fragment)) and is_view(url._replace(fragment=""))


def embedded_number(url: SplitResult) -> int | None:
    match = EMBEDDED.fullmatch(url.fragment)
    return int(match.group(1)) if match and is_view(url._replace(fragment="")) else None
