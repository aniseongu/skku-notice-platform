"""URL policy for the public notice board of the SKKU field practice center (tollgate.skku.edu).

The board links articles through a form post with a 32-hex `encBbsSeq`. A plain GET of `view.do` with the same
value returns the same public page, so that address is stored. The app and the database need a numeric article
number, so the hex value is stored as its decimal integer; the conversion is exact in both directions.
"""

import base64
import hashlib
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
DATA_IMAGES_TOTAL_CHARS = 6 * 1024 * 1024  # 한 글 본문에 싣는 data: 그림 합계
EMBEDDED = re.compile(r"embedded-image-([0-9a-f]{16})")
SIGNATURES = {"png": (b"\x89PNG\r\n\x1a\n",), "jpeg": (b"\xff\xd8\xff",), "gif": (b"GIF87a", b"GIF89a")}


def data_image(src: str) -> str | None:
    """정상적인 래스터 data: 그림이면 공백을 뺀 주소를, 아니면 None. 파일 머리가 선언한 형식과 맞아야 한다."""
    compact = re.sub(r"\s+", "", src or "")
    match = DATA_IMAGE.fullmatch(compact)
    if not match or len(compact) > DATA_IMAGE_MAX_CHARS or len(match.group(2)) % 4:
        return None
    try:
        head = base64.b64decode(match.group(2)[:24], validate=True)
    except ValueError:
        return None
    kind = match.group(1)
    if kind == "webp":
        return compact if head[:4] == b"RIFF" and head[8:12] == b"WEBP" else None
    ok = head.startswith(SIGNATURES[kind])
    return compact if ok else None


def data_image_hash(data: str) -> str:
    """data: 그림을 가리키는 짧은 해시(내부 주소에 쓴다). base64 표기가 달라도 같은 그림이면 같다."""
    return hashlib.sha256(base64.b64decode(data.split(",", 1)[1], validate=True)).hexdigest()[:16]


def kept_data_images(sources: list[str]) -> list[str]:
    """본문 순서대로 실을 data: 그림(중복 없이, 합계 상한 안). 본문 표시와 OCR 후보가 같은 결과를 쓴다."""
    kept: list[str] = []
    seen: set[str] = set()
    total = 0
    for source in sources:
        data = data_image(source)
        if not data:
            continue
        digest = data_image_hash(data)
        if digest in seen:
            continue
        if total + len(data) > DATA_IMAGES_TOTAL_CHARS:
            continue
        seen.add(digest)
        total += len(data)
        kept.append(data)
    return kept


def embedded_ref(view: str, data: str) -> str:
    """OCR이 원문 쪽을 다시 읽어 같은 내용의 data: 그림을 찾게 하는 내부 주소.

    순서가 아니라 내용 해시로 가리켜, 원문 그림이 바뀌거나 순서가 달라져도 다른 그림을 읽지 않는다."""
    return f"{view}#embedded-image-{data_image_hash(data)}"


def is_embedded(url: SplitResult) -> bool:
    return embedded_hash(url) is not None


def embedded_hash(url: SplitResult) -> str | None:
    match = EMBEDDED.fullmatch(url.fragment)
    return match.group(1) if match and is_view(url._replace(fragment="")) else None
