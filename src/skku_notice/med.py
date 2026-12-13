"""Narrow URL policy for the public medical college ASP notice board."""

import re
from urllib.parse import SplitResult

HOST = "www.skkumed.ac.kr"
ORIGIN = f"https://{HOST}"
LIST_URL = f"{ORIGIN}/community_notice.asp"
ARTICLE = re.compile(r"bcode=nt&number=([0-9]+)")
IMAGE = re.compile(r"/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.(?i:png|jpe?g|gif|webp)")


def is_origin(url: SplitResult) -> bool:
    return url.scheme == "https" and url.netloc.lower() == HOST


def is_list(url: SplitResult) -> bool:
    return (is_origin(url) and url.path == "/community_notice.asp" and not url.fragment
            and (not url.query or bool(re.fullmatch(r"pg=[1-9][0-9]*", url.query))))


def article_no(url: SplitResult, *, from_list: bool = False) -> str | None:
    query = re.sub(r"&pg=[1-9][0-9]*$", "", url.query) if from_list else url.query
    match = ARTICLE.fullmatch(query)
    if is_origin(url) and url.path == "/community_notice_w.asp" and not url.fragment and match:
        return match[1]
    return None


def article_url(number: str) -> str:
    return f"{ORIGIN}/community_notice_w.asp?bcode=nt&number={number}"


def is_image(url: SplitResult) -> bool:
    return is_origin(url) and bool(IMAGE.fullmatch(url.path)) and not url.query and not url.fragment
