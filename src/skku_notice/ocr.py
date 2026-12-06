"""Read text from public notice images with a lazy local OCR engine."""

import csv
import hashlib
import logging
import math
import time
import warnings
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from functools import lru_cache, partial
from io import BytesIO, StringIO
from threading import Lock

from PIL import Image, UnidentifiedImageError

logger = logging.getLogger(__name__)
MAX_DECODE_BYTES = 80_000_000
DET_STRIDE = 32
TILE_SIZE = 832
TILE_OVERLAP = 256  # A headline can cross a seam and still fit in either window.
SEAM_MARGIN = 12  # DB detection can end a few pixels before the crop boundary.
REREAD_SCORE = 0.94
REREAD_MIN_GAIN = 0.02
REREAD_PADDING = 2

PixelBox = tuple[int, int, int, int]
Box = tuple[float, float, float, float]


class PermanentImageError(ValueError):
    """The image cannot safely be processed on a later attempt either."""


class UnsupportedImageError(PermanentImageError):
    """Pillow cannot identify the image format."""


def _open_image(data: bytes) -> Image.Image:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            return Image.open(BytesIO(data))
    except UnidentifiedImageError as exc:
        raise UnsupportedImageError("unreadable image") from exc
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise PermanentImageError("image too large") from exc
    except (OSError, SyntaxError) as exc:
        raise PermanentImageError("unreadable image") from exc


def _decode_bytes(image: Image.Image) -> int:
    # Pillow uses one byte per pixel even for mode 1, and four for RGB.
    bytes_per_pixel = {"1": 1, "L": 1, "P": 1, "I;16": 2, "I;16B": 2}.get(image.mode, 4)
    if image.format == "WEBP":
        bytes_per_pixel += 12  # libwebp canvases and a raw frame before Pillow's copy
    if image.format == "JPEG" and image.info.get("progressive"):
        bytes_per_pixel += 6  # full-resolution DCT coefficients, even in draft mode
    return image.width * image.height * bytes_per_pixel


def _prepare_image(image: Image.Image) -> None:
    width, height = image.size
    if image.format == "JPEG" and not image.info.get("progressive"):
        # Reduce only when the full raster would exceed the decode budget.
        for divisor in (2, 4, 8):
            if _decode_bytes(image) <= MAX_DECODE_BYTES:
                break
            if math.ceil(width / divisor) * math.ceil(height / divisor) * 4 <= MAX_DECODE_BYTES:
                image.draft("RGB", (max(1, width // divisor), max(1, height // divisor)))
                break
    if _decode_bytes(image) > MAX_DECODE_BYTES:
        raise PermanentImageError(f"image too large original={width}x{height}")


def validate_image(data: bytes) -> None:
    with _open_image(data) as image:
        _prepare_image(image)


@contextmanager
def _prepared_image(data: bytes):
    try:
        image = _open_image(data)
    except UnsupportedImageError:
        # Keep the reader's engine fallback. The queue validates formats first.
        yield None, (0, 0)
        return
    with image:
        original = image.size
        _prepare_image(image)
        yield image, original


def _axis_tiles(length: int) -> Iterator[tuple[int, int]]:
    if length <= TILE_SIZE:
        yield 0, length
        return
    span = _pad_axis(length) - TILE_OVERLAP
    count = math.ceil(span / (TILE_SIZE - TILE_OVERLAP))
    for index in range(count):
        # Keep the detector's stride aligned through the overlap.
        start = index * span // count // DET_STRIDE * DET_STRIDE
        end = (index + 1) * span // count // DET_STRIDE * DET_STRIDE + TILE_OVERLAP
        yield start, min(end, length)


def _tile_boxes(width: int, height: int) -> Iterator[PixelBox]:
    columns = list(_axis_tiles(width))
    for top, bottom in _axis_tiles(height):
        for left, right in columns:
            yield left, top, right, bottom


def _pad_axis(length: int) -> int:
    return math.ceil(length / DET_STRIDE) * DET_STRIDE


def _encode_crop(image: Image.Image, box: PixelBox, *, pad: bool = False) -> bytes:
    with image.crop(box) as cropped, BytesIO() as buffer:
        mode = "RGBA" if "A" in cropped.getbands() or "transparency" in cropped.info else "RGB"
        with cropped.convert(mode) as tile:
            width, height = _pad_axis(tile.width), _pad_axis(tile.height)
            if not pad or tile.size == (width, height):
                tile.save(buffer, format="PNG")
            else:
                fill = (0, 0, 0, 0) if mode == "RGBA" else "white"
                with Image.new(mode, (width, height), fill) as padded:
                    padded.paste(tile, (0, 0))
                    padded.save(buffer, format="PNG")
        return buffer.getvalue()


def _image_tiles(
    image: Image.Image | None, data: bytes, original: tuple[int, int], *, stage: str
) -> Iterator[tuple[bytes, PixelBox]]:
    """Log the crop plan before loading the source raster."""
    if image is None:
        yield data, (0, 0, 0, 0)
        return
    boxes = list(_tile_boxes(*image.size))
    sizes = dict.fromkeys(
        f"{_pad_axis(right - left)}x{_pad_axis(bottom - top)}"
        if stage != "tesseract" else f"{right - left}x{bottom - top}"
        for left, top, right, bottom in boxes
    )
    image_id = hashlib.sha256(data).hexdigest()[:12]
    print(
        f"OCR image={image_id} stage={stage} original={original[0]}x{original[1]} bytes={len(data)} "
        f"decode={image.width}x{image.height} tiles={len(boxes)} ocr_inputs={','.join(sizes)}",
        flush=True,
    )
    for box in boxes:
        yield _encode_crop(image, box, pad=stage != "tesseract"), box


LINE_OVERLAP = 0.5  # 세로로 이 비율 이상 겹치면 같은 줄
LINE_GAP = 3.0  # 같은 줄에서 상자 사이 간격이 글자 높이의 이 배수를 넘으면 다른 칸(단)으로 본다


def _bounds(box) -> tuple[float, float, float, float]:
    xs = [float(point[0]) for point in box]
    ys = [float(point[1]) for point in box]
    return min(xs), min(ys), max(xs), max(ys)


def stitch_lines(boxes, texts) -> list[str]:
    """같은 시각 줄에서 감지기가 단어 사이 간격마다 쪼갠 상자를 한 줄로 잇는다.

    MMOCR의 stitch_boxes_into_lines(Apache-2.0, open-mmlab/mmocr)의 방식을 따른다:
    세로 겹침 비율이 충분한 이웃 상자를 한 줄로 묶고, 가로 간격이 줄 높이에 비해 크면 잇지 않으며,
    줄은 위에서 아래로, 줄 안은 왼쪽에서 오른쪽으로 놓는다. 서로 먼 두 단은 따로 둔다.
    """
    items = []
    for box, text in zip(boxes, texts, strict=False):
        text = str(text).strip()
        if text:
            x0, y0, x1, y1 = _bounds(box)
            items.append((x0, y0, x1, y1, text))
    items.sort(key=lambda item: item[1] + item[3])
    rows: list[list[tuple]] = []
    spans: list[list[float]] = []
    for item in items:
        _, y0, _, y1, _ = item
        for row, span in zip(rows, spans, strict=True):
            overlap = min(y1, span[1]) - max(y0, span[0])
            if overlap >= LINE_OVERLAP * min(y1 - y0, span[1] - span[0]) and overlap > 0:
                row.append(item)
                span[0], span[1] = min(span[0], y0), max(span[1], y1)
                break
        else:
            rows.append([item])
            spans.append([y0, y1])
    lines = []
    for row in rows:
        row.sort(key=lambda item: item[0])
        group = [row[0]]
        groups = [group]
        for item in row[1:]:
            height = max(group[-1][3] - group[-1][1], item[3] - item[1])
            if item[0] - max(member[2] for member in group) <= LINE_GAP * height:
                group.append(item)
            else:
                group = [item]
                groups.append(group)
        for group in groups:
            lines.append(" ".join(member[4] for member in group))
    return lines


@dataclass(frozen=True)
class Detection:
    box: Box
    tile: Box
    text: str
    score: float = 0.0


def _quad(box: Box) -> tuple:
    x0, y0, x1, y1 = box
    return ((x0, y0), (x1, y0), (x1, y1), (x0, y1))


def _at_seam(hit: Detection, edge: int, extent: tuple[int, int], margin: tuple[float, float]) -> bool:
    axis = edge % 2
    return 0 < hit.tile[edge] < extent[axis] and abs(hit.box[edge] - hit.tile[edge]) <= margin[axis]


def _overlap(a: Box, b: Box, axis: int) -> float:
    return max(0.0, min(a[axis + 2], b[axis + 2]) - max(a[axis], b[axis]))


def _area(box: Box) -> float:
    return (box[2] - box[0]) * (box[3] - box[1])


def _same_row(a: Box, b: Box, axis: int) -> bool:
    # Compare the axis perpendicular to the seam fragment's extension.
    overlap = _overlap(a, b, axis)
    return overlap > 0 and overlap >= 0.7 * max(a[axis + 2] - a[axis], b[axis + 2] - b[axis])


def _text_key(text: str) -> str:
    return "".join(text.split()).casefold()


def _is_duplicate(a: Detection, b: Detection) -> bool:
    if a.tile == b.tile:
        return False
    shared_x = _overlap(a.box, b.box, 0)
    shared_y = _overlap(a.box, b.box, 1)
    shared = shared_x * shared_y
    iou = shared / (_area(a.box) + _area(b.box) - shared)
    if iou >= 0.35 and _text_key(a.text) == _text_key(b.text):
        return True
    # Long fragments can overlap heavily while still having distinct ends.
    return (iou >= 0.65
            and shared_x >= 0.8 * max(a.box[2] - a.box[0], b.box[2] - b.box[0])
            and shared_y >= 0.8 * max(a.box[3] - a.box[1], b.box[3] - b.box[1]))


def _covered_fragment(
    fragment: Detection, whole: Detection, extent: tuple[int, int], margin: tuple[float, float]
) -> bool:
    if fragment.tile == whole.tile:
        return False
    shared = _overlap(fragment.box, whole.box, 0) * _overlap(fragment.box, whole.box, 1)
    if shared < 0.64 * _area(fragment.box):
        return False
    for edge in range(4):
        axis = edge % 2
        direction = -1 if edge < 2 else 1
        opposite = (edge + 2) % 4
        if (_at_seam(fragment, edge, extent, margin)
                and (whole.box[edge] - fragment.tile[edge]) * direction > 0
                and (whole.box[opposite] - fragment.box[opposite]) * direction <= margin[axis]
                and _same_row(fragment.box, whole.box, 1 - axis)):
            return True
    return False


def _fragments_join(a: Detection, b: Detection, extent: tuple[int, int], margin: tuple[float, float]) -> bool:
    if a.tile == b.tile:
        return False
    for axis in (0, 1):
        start, end = sorted((a, b), key=lambda item: item.box[axis])
        trailing = axis + 2
        if (start.tile[axis] < end.tile[axis] < start.tile[trailing] < end.tile[trailing]
                and _overlap(start.tile, end.tile, 1 - axis) > 0
                and _at_seam(start, trailing, extent, margin)
                and _at_seam(end, axis, extent, margin)
                and start.box[trailing] < end.box[trailing]
                and end.box[axis] - start.box[trailing] <= margin[axis]
                and _same_row(start.box, end.box, 1 - axis)):
            return True
    return False


def _union(boxes) -> Box:
    return (min(box[0] for box in boxes), min(box[1] for box in boxes),
            max(box[2] for box in boxes), max(box[3] for box in boxes))


def _join_fragment_text(parts: list[Detection]) -> str:
    text = parts[0].text
    for part in parts[1:]:
        other = part.text
        for length in range(min(len(text), len(other)), 1, -1):
            if text[-length:].casefold() == other[:length].casefold():
                text += other[length:]
                break
        else:
            text += " " + other
    return text


def _reconcile_tiles(
    hits: list[Detection], extent: tuple[int, int], scale: tuple[float, float], reread=None
) -> list[str]:
    margin = SEAM_MARGIN * scale[0], SEAM_MARGIN * scale[1]

    def quality(hit):
        clips = sum(_at_seam(hit, edge, extent, margin) for edge in range(4))
        return -clips, hit.score, _area(hit.box)

    # Prefer complete detections and keep neighboring occurrences of the same text.
    distinct: list[Detection] = []
    for hit in sorted(hits, key=quality, reverse=True):
        if not any(
            _is_duplicate(hit, kept) or _covered_fragment(hit, kept, extent, margin)
            for kept in distinct
        ):
            distinct.append(hit)

    groups: list[list[Detection]] = []
    for hit in sorted(distinct, key=lambda item: (item.box[1], item.box[0])):
        # A fragment may connect two existing groups across a tile corner.
        group = [hit]
        separate = []
        for others in groups:
            if any(_fragments_join(hit, other, extent, margin) for other in others):
                group.extend(others)
            else:
                separate.append(others)
        groups = [*separate, group]

    boxes, texts = [], []
    for group in groups:
        bounds = _union([hit.box for hit in group])
        group.sort(key=lambda hit: (hit.box[0], hit.box[1]))
        text = _join_fragment_text(group)
        score = group[0].score
        if reread and (len(group) > 1 or 0 < score < REREAD_SCORE):
            alternative, confidence = reread(bounds)
            if alternative and (len(group) > 1 or confidence >= score + REREAD_MIN_GAIN):
                text = alternative
        boxes.append(_quad(bounds))
        texts.append(text)
    return stitch_lines(boxes, texts)


def _offset_box(box: Box, tile: PixelBox, scale: tuple[float, float]) -> Box:
    left, top, right, bottom = tile
    x0, y0, x1, y1 = box
    return (min(right, max(0, x0) + left) * scale[0], min(bottom, max(0, y0) + top) * scale[1],
            min(right, max(0, x1) + left) * scale[0], min(bottom, max(0, y1) + top) * scale[1])


def _tile_detections(result, tile: PixelBox, scale: tuple[float, float], hits: list[Detection]) -> list[str]:
    texts = result.txts or ()
    boxes = getattr(result, "boxes", None)
    if boxes is None or len(boxes) != len(texts):
        return [text.strip() for text in texts if text.strip()]
    scores = getattr(result, "scores", None)
    footprint = _offset_box((0, 0, tile[2] - tile[0], tile[3] - tile[1]), tile, scale)
    for index, (box, text) in enumerate(zip(boxes, texts, strict=True)):
        bounds = _offset_box(_bounds(box), tile, scale)
        text = text.strip()
        if text and _area(bounds) > 0:
            score = scores[index] if scores is not None else 0.0
            hits.append(Detection(bounds, footprint, text, score))
    return []


# 2단계 읽기: 감지 기준을 낮추고 영역을 더 넓게 잡는다.
# 기본 설정이 놓친 "근무시간" 줄이 실제 공고에서 이 설정으로만 읽혔다.
SENSITIVE = {"box_thresh": 0.4, "unclip_ratio": 2.0}
_ENGINE_LOCK = Lock()


@lru_cache(maxsize=1)
def _engine():
    from rapidocr import EngineType, ModelType, OCRVersion, RapidOCR

    return RapidOCR(params={
        "EngineConfig.onnxruntime.enable_cpu_mem_arena": False,
        "EngineConfig.onnxruntime.intra_op_num_threads": 1,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        "Global.use_preprocess_img": False,
        "Det.engine_type": EngineType.ONNXRUNTIME,
        "Det.model_type": ModelType.MOBILE,
        "Det.ocr_version": OCRVersion.PPOCRV5,
        "Det.limit_type": "max",
        "Det.limit_side_len": TILE_SIZE,
        "Global.use_vertical_padding": False,
        "Rec.engine_type": EngineType.ONNXRUNTIME,
        "Rec.lang_type": "korean",
        "Rec.model_type": ModelType.MOBILE,
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.rec_batch_num": 1,
    })


def _read_tile(engine, tile: bytes, *, sensitive: bool):
    # RapidOCR mutates its settings on every call. Restore them under the lock.
    with _ENGINE_LOCK:
        if not sensitive:
            return engine(tile)
        original = {key: engine.cfg.Det[key] for key in SENSITIVE}
        try:
            return engine(tile, **SENSITIVE)
        finally:
            engine.update_params(**original)


def _reread_line(engine, image: Image.Image, scale: tuple[float, float], bounds: Box) -> tuple[str, float]:
    x0, y0, x1, y1 = bounds
    left = max(0, math.floor(x0 / scale[0]) - REREAD_PADDING)
    top = max(0, math.floor(y0 / scale[1]) - REREAD_PADDING)
    right = min(image.width, math.ceil(x1 / scale[0]) + REREAD_PADDING)
    bottom = min(image.height, math.ceil(y1 / scale[1]) + REREAD_PADDING)
    width, height = right - left, bottom - top
    # Recognition expands wide inputs to a fixed height. Bound that tensor too.
    if max(width, height) > 2 * TILE_SIZE or width > 128 * height:
        return "", 0.0
    try:
        tile = _encode_crop(image, (left, top, right, bottom))
        with _ENGINE_LOCK:
            use_det = engine.use_det
            try:
                result = engine(tile, use_det=False)
            finally:
                engine.update_params(use_det=use_det)
        if result.txts and result.scores[0] >= engine.text_score:
            return result.txts[0].strip(), result.scores[0]
    except Exception as exc:
        logger.warning("그림 경계 줄 읽기 실패: %s", type(exc).__name__)
    return "", 0.0


def read_images(images: list[bytes], *, sensitive: bool = False) -> str:
    engine = None
    lines = []
    for data in images:
        try:
            with _prepared_image(data) as (image, original):
                stage = "rapidocr-sensitive" if sensitive else "rapidocr"
                scale = (original[0] / image.width, original[1] / image.height) if image else (1.0, 1.0)
                hits: list[Detection] = []
                try:
                    for tile, box in _image_tiles(image, data, original, stage=stage):
                        if engine is None:
                            try:
                                engine = _engine()
                            except Exception as exc:
                                logger.warning("그림 글자 읽기 실패: %s", type(exc).__name__)
                                return ""
                        result = _read_tile(engine, tile, sensitive=sensitive)
                        lines.extend(_tile_detections(result, box, scale, hits))
                        del result  # RapidOCR's output holds the tile raster.
                finally:
                    if image is not None and hits:
                        reread = partial(_reread_line, engine, image, scale)
                        lines.extend(_reconcile_tiles(hits, original, scale, reread))
        except PermanentImageError:
            raise
        except Exception as exc:
            logger.warning("그림 글자 읽기 실패: %s", type(exc).__name__)
    return "\n".join(lines)


def _merge(first: str, extra: str) -> str:
    """처음 읽은 글에 없는 줄만 뒤에 붙인다(순서와 기존 글은 그대로 둔다)."""
    seen = {line.strip() for line in first.splitlines()}
    added = [line for line in extra.splitlines() if line.strip() and line.strip() not in seen]
    return "\n".join([first, *added]) if added else first


def _tesseract(images: list[bytes]) -> str:
    """3단계 보조 도구: 서버에 tesseract(kor)가 설치되어 있을 때만 쓴다. 없으면 빈 글을 돌려준다."""
    import shutil
    import subprocess
    import tempfile

    if not shutil.which("tesseract"):
        return ""
    out = []
    for data in images:
        deadline = time.monotonic() + 120
        hits: list[Detection] = []
        with _prepared_image(data) as (image, original):
            scale = (original[0] / image.width, original[1] / image.height) if image else (1.0, 1.0)
            for tile, box in _image_tiles(image, data, original, stage="tesseract"):
                with tempfile.NamedTemporaryFile(suffix=".img") as handle:
                    handle.write(tile)
                    handle.flush()
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    try:
                        run = subprocess.run(
                            ["tesseract", handle.name, "-", "-l", "kor+eng", "--psm", "6", "tsv"],
                            capture_output=True, text=True, timeout=remaining, check=False,
                        )
                    except subprocess.TimeoutExpired as exc:
                        logger.warning("tesseract 실패: %s", type(exc).__name__)
                        break
                    except (OSError, subprocess.SubprocessError) as exc:
                        logger.warning("tesseract 실패: %s", type(exc).__name__)
                        continue
                    hits.extend(_tesseract_detections(run.stdout, box, scale))
            out.extend(_reconcile_tiles(hits, original, scale))
    return "\n".join(out)


def _tesseract_detections(stdout: str, tile: PixelBox, scale: tuple[float, float]) -> list[Detection]:
    lines = {}
    for row in csv.DictReader(StringIO(stdout), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] == "5" and (text := (row.get("text") or "").strip()):
            key = row["page_num"], row["block_num"], row["par_num"], row["line_num"]
            x, y, width, height = (int(row[key]) for key in ("left", "top", "width", "height"))
            if width > 0 and height > 0:
                lines.setdefault(key, []).append(((x, y, x + width, y + height), text))
    footprint = _offset_box((0, 0, tile[2] - tile[0], tile[3] - tile[1]), tile, scale)
    return [
        Detection(_offset_box(_union([box for box, _ in words]), tile, scale),
                  footprint, " ".join(text for _, text in words))
        for words in lines.values()
    ]


def read_until_complete(images: list[bytes], text: str, complete) -> str:
    """사슬 읽기: 처음 읽은 글이 충분하지 않으면(complete가 False) 다음 방법으로 놓친 줄을 보탠다.

    1) 기본 RapidOCR(이미 읽은 text) -> 2) 민감한 RapidOCR(감지 기준 낮춤) -> 3) tesseract(설치되어 있을 때).
    각 단계가 실패해도 앞 단계의 글은 남고, 충분해지면 멈춘다.
    """
    steps = (
        ("민감한 읽기", lambda: read_images(images, sensitive=True)),
        ("tesseract", lambda: _tesseract(images)),
    )
    for name, step in steps:
        if complete(text):
            break
        try:
            extra = step()
        except Exception as exc:
            logger.warning("%s 실패: %s", name, type(exc).__name__)
            continue
        text = _merge(text, extra)
    return text
