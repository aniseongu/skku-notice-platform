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
