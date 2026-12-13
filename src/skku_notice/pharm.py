"""Narrow URL policy for the public pharmacy GnuBoard notice board."""

import re
from urllib.parse import SplitResult

HOST = "pharm.skku.edu"
ORIGIN = f"https://{HOST}"
LIST_URL = f"{ORIGIN}/bbs/board.php?bo_table=notice"
ARTICLE = re.compile(r"bo_table=notice&wr_id=([0-9]+)")
LIST = re.compile(r"bo_table=notice(?:&page=[1-9][0-9]*)?")
IMAGE = re.compile(r"/data/(?:file/notice|editor/[0-9]{4})/[a-zA-Z0-9_-]+\.(?i:png|jpe?g|gif|webp)")


def is_origin(url: SplitResult) -> bool:
    return url.scheme == "https" and url.netloc.lower() == HOST


def is_list(url: SplitResult) -> bool:
    return (is_origin(url) and url.path == "/bbs/board.php" and not url.fragment
            and bool(LIST.fullmatch(url.query)))


def article_no(url: SplitResult) -> str | None:
    match = ARTICLE.fullmatch(url.query)
    if is_origin(url) and url.path == "/bbs/board.php" and not url.fragment and match:
        return match[1]
    return None


def article_url(number: str) -> str:
    return f"{LIST_URL}&wr_id={number}"


def is_image(url: SplitResult) -> bool:
    return is_origin(url) and bool(IMAGE.fullmatch(url.path)) and not url.query and not url.fragment


def is_attachment(url: SplitResult, number: str) -> bool:
    return (is_origin(url) and url.path == "/bbs/download.php" and not url.fragment
            and bool(re.fullmatch(rf"bo_table=notice&wr_id={re.escape(number)}&no=[0-9]+", url.query)))
