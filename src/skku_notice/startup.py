"""URL policy for the public SKKU Startup notice board."""

import re
from urllib.parse import SplitResult

HOST = "skkustartup.kr"
ORIGIN = f"https://{HOST}"
IMAGE_HOST = "skkustartup-s3.s3.ap-northeast-2.amazonaws.com"
ARTICLE = re.compile(rf"{re.escape(ORIGIN)}/notice_s/([0-9]+)")
LIST = re.compile(rf"{re.escape(ORIGIN)}/(?:notice_s|index\.php\?mid=notice_s&page=[1-9][0-9]*)")
IMAGE = re.compile(rf"https://{re.escape(IMAGE_HOST)}/files/attach/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*"
                   r"[A-Za-z0-9_-][A-Za-z0-9_.-]*")


def related(url: SplitResult) -> bool:
    authority = url.netloc.lower()
    return HOST in authority or IMAGE_HOST in authority


def is_list(url: str) -> bool:
    return LIST.fullmatch(url) is not None


def article_no(url: str) -> str | None:
    match = ARTICLE.fullmatch(url)
    return match[1] if match else None


def is_image(url: str) -> bool:
    return IMAGE.fullmatch(url) is not None
