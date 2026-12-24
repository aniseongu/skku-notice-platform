"""URL policy for the public semiconductor specialized-university notice board (ssu.skku.edu, OxBBS).

Body links and images need no extra rule: the generic `*.skku.edu` rules of the workers and web apply.
"""

import re
from urllib.parse import SplitResult

HOST = "ssu.skku.edu"
ORIGIN = f"https://{HOST}"
LIST_URL = f"{ORIGIN}/index.php?mp=4_1"
ARTICLE = re.compile(rf"{re.escape(ORIGIN)}/index\.php\?mt=page&mp=4_1&mm=oxbbs&oxid=1&BID=([0-9]+)&cmd=view")


def is_origin(url: SplitResult) -> bool:
    return url.netloc.lower() == HOST


def is_list(url: str) -> bool:
    return url == LIST_URL


def article_url(number: str) -> str:
    return f"{ORIGIN}/index.php?mt=page&mp=4_1&mm=oxbbs&oxid=1&BID={number}&cmd=view"


def article_no(url: str) -> str | None:
    match = ARTICLE.fullmatch(url)
    return match[1] if match else None
