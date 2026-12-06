"""Read text from public notice images with a lazy local OCR engine."""

import csv
import hashlib
import logging
import math
import struct
import time
import warnings
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from difflib import SequenceMatcher
from functools import lru_cache, partial
from io import BytesIO, StringIO
from threading import Lock

from PIL import Image, UnidentifiedImageError

logger = logging.getLogger(__name__)
MAX_DECODE_BYTES = 80_000_000
DET_STRIDE = 32
TILE_SIZE = 832
TILE_OVERLAP = 256  # A headline can cross a seam and still fit in either window.
MAX_TILES = 120
MIN_IMAGE_SIDE = 32
MAX_ASPECT_RATIO = 60
SEAM_MARGIN = 12  # DB detection can end a few pixels before the crop boundary.
REREAD_SCORE = 0.94
REREAD_MIN_SIMILARITY = 0.8
REREAD_PADDING = 2
MIN_CLIPPED_TEXT_OVERLAP = 12

PixelBox = tuple[int, int, int, int]
Box = tuple[float, float, float, float]
Point = tuple[float, float]
Quad = tuple[Point, Point, Point, Point]


class PermanentImageError(ValueError):
    """The image cannot safely be processed on a later attempt either."""


class UnsupportedImageError(PermanentImageError):
    """The image has no supported, readable header."""


class OCRDeadlineExceeded(TimeoutError):
    """The batch ran out of time and this image can be retried."""


def check_deadline(deadline: float | None) -> None:
    if deadline is not None and time.monotonic() >= deadline:
        raise OCRDeadlineExceeded


def _webp_size(data: bytes) -> tuple[int, int]:
    chunk = data[12:16]
    end = 20 + int.from_bytes(data[16:20], "little")
    riff_end = 8 + int.from_bytes(data[4:8], "little")
    if end + (end % 2) <= riff_end <= len(data):
        if chunk == b"VP8X" and end == 30:
            return int.from_bytes(data[24:27], "little") + 1, int.from_bytes(data[27:30], "little") + 1
        if chunk == b"VP8L" and end >= 25 and data[20] == 0x2F:
            bits, = struct.unpack_from("<I", data, 21)
            return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
        if chunk == b"VP8 " and end >= 30 and data[23:26] == b"\x9d\x01\x2a":
            width, height = struct.unpack_from("<HH", data, 26)
            return width & 0x3FFF, height & 0x3FFF
    raise UnsupportedImageError("unreadable WebP header")


def _jpeg_header(data: bytes) -> tuple[int, int, int, bool]:
    offset = 2
    frame = None
    while offset + 3 < len(data) and data[offset] == 0xFF:
        while offset + 3 < len(data) and data[offset + 1] == 0xFF:
            offset += 1  # Marker padding.
        offset += 1
        if offset + 2 >= len(data):
            break
        marker = data[offset]
        size, = struct.unpack_from(">H", data, offset + 1)
        end = offset + 1 + size
        if size < 2 or end > len(data):
            break
        if marker in (0xC0, 0xC1, 0xC2) and frame is None and size >= 8:
            precision, height, width, components = struct.unpack_from(">BHHB", data, offset + 3)
            if precision != 8 or components not in (1, 3, 4) or size != 8 + 3 * components:
                break
            frame = width, height, components, marker == 0xC2
        elif marker == 0xDA and frame is not None and size >= 6:
            width, height, components, progressive = frame
            # A non-interleaved scan can also require full-resolution coefficients.
            return width, height, components, progressive or data[offset + 3] != components
        elif marker not in (0xC4, 0xCC, 0xDB, 0xDD, 0xFE) and not 0xE0 <= marker <= 0xEF:
            break
        offset = end
    raise UnsupportedImageError("unreadable JPEG header")


def _image_header(data: bytes) -> tuple[str, int, int, int, bool]:
    if data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") and len(data) >= 33:
        width, height, depth, color = struct.unpack_from(">IIBB", data, 16)
        pixel_bytes = {0: 2 if depth == 16 else 1, 3: 1}.get(color, 4)
        return "PNG", width, height, pixel_bytes, False
    if data.startswith((b"GIF87a", b"GIF89a")) and len(data) >= 13:
        width, height = struct.unpack_from("<HH", data, 6)
        return "GIF", width, height, 4, False
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        width, height = _webp_size(data)
        # libwebp canvases and a raw frame before Pillow's copy.
        return "WEBP", width, height, 16, False
    if data.startswith(b"\xff\xd8"):
        width, height, components, full_coefficients = _jpeg_header(data)
        pixel_bytes = 1 if components == 1 else 4
        if full_coefficients:
            pixel_bytes += max(6, 2 * components)
        return "JPEG", width, height, pixel_bytes, not full_coefficients
    raise UnsupportedImageError("unsupported image format")


def _tile_count(width: int, height: int) -> int:
    return _axis_tile_count(width) * _axis_tile_count(height)


def _fit_tile_size(width: int, height: int, max_pixels: int) -> tuple[int, int]:
    """Largest same-aspect size with at most MAX_TILES tiles and max_pixels pixels."""
    scale = math.sqrt(MAX_TILES * (TILE_SIZE - TILE_OVERLAP) ** 2 / (width * height))
    while True:
        size = max(1, int(width * scale)), max(1, int(height * scale))
        if _tile_count(*size) <= MAX_TILES and size[0] * size[1] <= max_pixels:
            return size
        scale *= 0.97


STRIP_ROWS = 256  # Source rows converted at a time, so the full raster is never copied.


def _downscale(image: Image.Image, size: tuple[int, int]) -> Image.Image:
    """Resize in strips with Lanczos; the caller keeps ownership of the source image."""
    mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
    width, height = image.size
    scale_y = height / size[1]
    margin = 4
    target = Image.new(mode, size, "white" if mode == "RGB" else (0, 0, 0, 0))
    try:
        step = max(1, STRIP_ROWS // max(1, math.ceil(scale_y)))
        for top in range(0, size[1], step):
            bottom = min(size[1], top + step)
            src_top, src_bottom = top * scale_y, bottom * scale_y
            crop_top = max(0, math.floor(src_top) - margin)
            crop_bottom = min(height, math.ceil(src_bottom) + margin)
            with image.crop((0, crop_top, width, crop_bottom)) as strip, strip.convert(mode) as converted:
                box = (0, src_top - crop_top, width, src_bottom - crop_top)
                with converted.resize((size[0], bottom - top), Image.Resampling.LANCZOS, box=box) as part:
                    target.paste(part, (0, top))
        return target
    except BaseException:
        target.close()
        raise


def _check_gif_frame(data: bytes, width: int, height: int) -> None:
    # Pillow can enlarge the canvas to the first frame and allocate its disposal buffer on open.
    offset = 13
    if data[10] & 0x80:
        offset += 3 * (2 << (data[10] & 7))
    while offset < len(data) and data[offset] == 0x21:
        offset += 2  # Extension introducer and label.
        while offset < len(data) and data[offset]:
            offset += 1 + data[offset]
        offset += 1  # End of extension sub-blocks.
    if offset + 10 > len(data) or data[offset] != 0x2C:
        raise UnsupportedImageError("unreadable GIF frame")
    left, top, frame_width, frame_height = struct.unpack_from("<HHHH", data, offset + 1)
    if not frame_width or not frame_height or left + frame_width > width or top + frame_height > height:
        raise PermanentImageError("GIF frame exceeds logical screen")


def _open_image(data: bytes) -> tuple[Image.Image, tuple[int, int]]:
    image_format, width, height, pixel_bytes, can_draft = _image_header(data)
    short, long = sorted((width, height))
    if Image.MAX_IMAGE_PIXELS is not None and width * height > Image.MAX_IMAGE_PIXELS:
        raise PermanentImageError(f"image too large original={width}x{height}")
    if short < MIN_IMAGE_SIDE or long > MAX_ASPECT_RATIO * short:
        raise PermanentImageError("extreme_aspect_ratio")
    divisor = 1
    decoded = width, height
    if can_draft and width * height * pixel_bytes > MAX_DECODE_BYTES:
        for divisor in (2, 4, 8):
            decoded = math.ceil(width / divisor), math.ceil(height / divisor)
            if decoded[0] * decoded[1] * 4 <= MAX_DECODE_BYTES:
                break
    if decoded[0] * decoded[1] * (pixel_bytes if divisor == 1 else 4) > MAX_DECODE_BYTES:
        raise PermanentImageError(f"image too large original={width}x{height}")
    # Too many tiles: shrink the raster instead of dropping its text (see _downscale below).
    fit = None
    if _tile_count(*decoded) > MAX_TILES:
        # The reduced RGB(A) raster must fit next to the source without raising the memory ceiling.
        budget = (MAX_DECODE_BYTES - decoded[0] * decoded[1] * (pixel_bytes if divisor == 1 else 4)) // 4
        if budget < MIN_IMAGE_SIDE * MIN_IMAGE_SIDE:
            raise PermanentImageError("too_many_tiles")
        fit = _fit_tile_size(*decoded, budget)
    if image_format == "GIF":
        _check_gif_frame(data, width, height)

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            image = Image.open(BytesIO(data), formats=[image_format])
    except UnidentifiedImageError as exc:
        raise UnsupportedImageError("unreadable image") from exc
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise PermanentImageError("image too large") from exc
    except (OSError, SyntaxError) as exc:
        raise PermanentImageError("unreadable image") from exc
    try:
        if image.size != (width, height):
            raise PermanentImageError("image dimensions disagree with header")
        if divisor != 1:
            image.draft("RGB", (width // divisor, height // divisor))
            if image.size != decoded:
                raise PermanentImageError(f"image too large original={width}x{height}")
        if fit is not None:
            # JPEG draft mode may decode big JPEGs at 1/2, 1/4 or 1/8 resolution (review note);
            # the OCR text then comes from the reduced raster. Behaviour is unchanged.
            if can_draft and divisor == 1:
                image.draft("RGB", fit)
            reduced = _downscale(image, fit)
            image.close()  # Release the original raster right away.
            image = reduced
        return image, (width, height)
    except BaseException:
        image.close()
        raise


def validate_image(data: bytes) -> None:
    with _prepared_image(data):
        pass


@contextmanager
def _prepared_image(data: bytes):
    image, original = _open_image(data)
    with image:
        yield image, original


def _axis_tile_count(length: int) -> int:
    if length <= TILE_SIZE:
        return 1
    return math.ceil((_pad_axis(length) - TILE_OVERLAP) / (TILE_SIZE - TILE_OVERLAP))


def _axis_tiles(length: int) -> Iterator[tuple[int, int]]:
    if length <= TILE_SIZE:
        yield 0, length
        return
    span = _pad_axis(length) - TILE_OVERLAP
    count = _axis_tile_count(length)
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
    image: Image.Image, data: bytes, original: tuple[int, int], *, stage: str, deadline: float | None = None
) -> Iterator[tuple[bytes, PixelBox]]:
    """Log the crop plan before loading the source raster."""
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
        check_deadline(deadline)
        yield _encode_crop(image, box, pad=stage != "tesseract"), box


LINE_OVERLAP = 0.5  # 세로로 이 비율 이상 겹치면 같은 줄
LINE_GAP = 3.0  # 같은 줄에서 상자 사이 간격이 글자 높이의 이 배수를 넘으면 다른 칸(단)으로 본다


def _bounds(box) -> tuple[float, float, float, float]:
    xs = [float(point[0]) for point in box]
    ys = [float(point[1]) for point in box]
    return min(xs), min(ys), max(xs), max(ys)


def stitch_lines(boxes, texts, *, deadline: float | None = None) -> list[str]:
    """같은 시각 줄에서 감지기가 단어 사이 간격마다 쪼갠 상자를 한 줄로 잇는다.

    MMOCR의 stitch_boxes_into_lines(Apache-2.0, open-mmlab/mmocr)의 방식을 따른다:
    세로 겹침 비율이 충분한 이웃 상자를 한 줄로 묶고, 가로 간격이 줄 높이에 비해 크면 잇지 않으며,
    줄은 위에서 아래로, 줄 안은 왼쪽에서 오른쪽으로 놓는다. 서로 먼 두 단은 따로 둔다.
    """
    items = []
    for box, text in zip(boxes, texts, strict=False):
        text = str(text).strip()
        if text:
            items.append((_bounds(box), box, text))
    items.sort(key=lambda item: item[0][1] + item[0][3])
    rows = []
    spans: list[list[float]] = []
    for item in items:
        check_deadline(deadline)
        bounds, points, _ = item
        _, y0, _, y1 = bounds
        for row, span in zip(rows, spans, strict=True):
            overlap = min(y1, span[1]) - max(y0, span[0])
            if (overlap > 0 and overlap >= LINE_OVERLAP * min(y1 - y0, span[1] - span[0])
                    and not any(_overlap(bounds, other, 0) > 0 and not _same_centerline(points, other_points)
                                for other, other_points, _ in row)):
                row.append(item)
                span[0], span[1] = min(span[0], y0), max(span[1], y1)
                break
        else:
            rows.append([item])
            spans.append([y0, y1])
    lines = []
    for row in rows:
        check_deadline(deadline)
        row.sort(key=lambda item: item[0][0])
        group = [row[0]]
        groups = [group]
        for item in row[1:]:
            previous, current = group[-1][0], item[0]
            height = max(previous[3] - previous[1], current[3] - current[1])
            if current[0] - max(member[0][2] for member in group) <= LINE_GAP * height:
                group.append(item)
            else:
                group = [item]
                groups.append(group)
        for group in groups:
            lines.append(" ".join(member[2] for member in group))
    return lines


@dataclass(frozen=True)
class Detection:
    box: Box
    tile: Box
    text: str
    score: float = 0.0
    points: Quad | None = None

    @property
    def polygon(self) -> Quad:
        return self.points if self.points is not None else _quad(self.box)


def _quad(box: Box) -> Quad:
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


def _centerline(points: Quad, axis: int | None) -> tuple[Point, Point, float]:
    a, b, c, d = points
    across = ((b[0] + c[0] - a[0] - d[0]) / 2, (b[1] + c[1] - a[1] - d[1]) / 2)
    down = ((d[0] + c[0] - a[0] - b[0]) / 2, (d[1] + c[1] - a[1] - b[1]) / 2)
    if axis is None:
        axis = int(math.hypot(*down) > math.hypot(*across))
    along, cross = (across, down) if axis == 0 else (down, across)
    length = math.hypot(*along)
    center = sum(p[0] for p in points) / 4, sum(p[1] for p in points) / 4
    if not length:
        return center, (0, 0), 0
    normal = -along[1] / length, along[0] / length
    thickness = abs(cross[0] * normal[0] + cross[1] * normal[1])
    return center, normal, thickness


def _same_centerline(a: Quad, b: Quad, axis: int | None = None) -> bool:
    center_a, normal_a, thickness_a = _centerline(a, axis)
    center_b, normal_b, thickness_b = _centerline(b, axis)
    dx, dy = center_a[0] - center_b[0], center_a[1] - center_b[1]
    distance = max(abs(dx * nx + dy * ny) for nx, ny in (normal_a, normal_b))
    return distance <= 0.35 * min(thickness_a, thickness_b)


def _polygon_overlap(a: Detection, b: Detection) -> tuple[float, float, float]:
    import cv2
    import numpy as np

    first = np.asarray(a.polygon, dtype=np.float32)
    second = np.asarray(b.polygon, dtype=np.float32)
    shared, _ = cv2.intersectConvexConvex(first, second)
    return shared, cv2.contourArea(first), cv2.contourArea(second)


def _is_duplicate(a: Detection, b: Detection) -> bool:
    if (a.tile == b.tile or not _overlap(a.box, b.box, 0) or not _overlap(a.box, b.box, 1)
            or _text_key(a.text) != _text_key(b.text) or not _same_centerline(a.polygon, b.polygon)):
        return False
    shared, area_a, area_b = _polygon_overlap(a, b)
    return shared > 0 and shared >= 0.35 * (area_a + area_b - shared)


def _covered_fragment(
    fragment: Detection, whole: Detection, extent: tuple[int, int], margin: tuple[float, float]
) -> bool:
    if (fragment.tile == whole.tile or not _overlap(fragment.box, whole.box, 0)
            or not _overlap(fragment.box, whole.box, 1)):
        return False
    for edge in range(4):
        axis = edge % 2
        direction = -1 if edge < 2 else 1
        opposite = (edge + 2) % 4
        if (_at_seam(fragment, edge, extent, margin)
                and (whole.box[edge] - fragment.tile[edge]) * direction > 0
                and (whole.box[opposite] - fragment.box[opposite]) * direction <= margin[axis]
                and _same_centerline(fragment.polygon, whole.polygon, axis)):
            shared, fragment_area, _ = _polygon_overlap(fragment, whole)
            return shared > 0 and shared >= 0.64 * fragment_area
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
                and _same_row(start.box, end.box, 1 - axis)
                and _same_centerline(start.polygon, end.polygon, axis)):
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
            suffix, prefix = text[-length:].casefold(), other[:length].casefold()
            # The leading character of a clipped overlap may be misread at the seam.
            if suffix == prefix or (length >= MIN_CLIPPED_TEXT_OVERLAP and suffix[1:] == prefix[1:]):
                text += other[length:]
                break
        else:
            text += " " + other
    return text


def _reconcile_tiles(
    hits: list[Detection], extent: tuple[int, int], scale: tuple[float, float], reread=None,
    *, deadline: float | None = None,
) -> list[str]:
    margin = SEAM_MARGIN * scale[0], SEAM_MARGIN * scale[1]

    def quality(hit):
        clips = sum(_at_seam(hit, edge, extent, margin) for edge in range(4))
        return -clips, hit.score, _area(hit.box)

    # Prefer complete detections and keep neighboring occurrences of the same text.
    distinct: list[Detection] = []
    for hit in sorted(hits, key=quality, reverse=True):
        check_deadline(deadline)
        if not any(
            _is_duplicate(hit, kept) or _covered_fragment(hit, kept, extent, margin)
            for kept in distinct
        ):
            distinct.append(hit)

    groups: list[list[Detection]] = []
    for hit in sorted(distinct, key=lambda item: (item.box[1], item.box[0])):
        check_deadline(deadline)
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
        check_deadline(deadline)
        bounds = _union([hit.box for hit in group])
        group.sort(key=lambda hit: (hit.box[0], hit.box[1]))
        text = _join_fragment_text(group)
        score = max(hit.score for hit in group)
        if reread and (len(group) > 1 or 0 < score < REREAD_SCORE):
            alternative, confidence = reread(bounds)
            check_deadline(deadline)
            if alternative and confidence > score:
                similarity = SequenceMatcher(None, _text_key(text), _text_key(alternative)).ratio()
                if similarity >= REREAD_MIN_SIMILARITY:
                    text = alternative
        boxes.append(group[0].polygon if len(group) == 1 else _quad(bounds))
        texts.append(text)
    return stitch_lines(boxes, texts, deadline=deadline)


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
            points = tuple(((float(x) + tile[0]) * scale[0], (float(y) + tile[1]) * scale[1]) for x, y in box)
            hits.append(Detection(bounds, footprint, text, score, points))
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


def _read_tile(engine, tile: bytes, *, sensitive: bool, deadline: float | None):
    # RapidOCR mutates its settings on every call. Restore them under the lock.
    with _ENGINE_LOCK:
        check_deadline(deadline)
        if not sensitive:
            return engine(tile)
        original = {key: engine.cfg.Det[key] for key in SENSITIVE}
        try:
            return engine(tile, **SENSITIVE)
        finally:
            engine.update_params(**original)


def _reread_line(
    engine, image: Image.Image, scale: tuple[float, float], bounds: Box, *, deadline: float | None
) -> tuple[str, float]:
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
            check_deadline(deadline)
            use_det = engine.use_det
            try:
                result = engine(tile, use_det=False)
            finally:
                engine.update_params(use_det=use_det)
        if result.txts and result.scores[0] >= engine.text_score:
            return result.txts[0].strip(), result.scores[0]
    except OCRDeadlineExceeded:
        raise
    except Exception as exc:
        logger.warning("그림 경계 줄 읽기 실패: %s", type(exc).__name__)
    return "", 0.0


def read_images(images: list[bytes], *, sensitive: bool = False, deadline: float | None = None) -> str:
    engine = None
    lines = []
    for data in images:
        check_deadline(deadline)
        try:
            with _prepared_image(data) as (image, original):
                stage = "rapidocr-sensitive" if sensitive else "rapidocr"
                scale = original[0] / image.width, original[1] / image.height
                single_tile = max(image.size) <= TILE_SIZE
                hits: list[Detection] = []
                try:
                    for tile, box in _image_tiles(image, data, original, stage=stage, deadline=deadline):
                        check_deadline(deadline)
                        if engine is None:
                            try:
                                engine = _engine()
                            except Exception as exc:
                                logger.warning("그림 글자 읽기 실패: %s", type(exc).__name__)
                                return ""
                        check_deadline(deadline)
                        result = _read_tile(engine, tile, sensitive=sensitive, deadline=deadline)
                        check_deadline(deadline)
                        if single_tile:
                            lines.extend(text.strip() for text in result.txts or () if text.strip())
                        else:
                            lines.extend(_tile_detections(result, box, scale, hits))
                        del result  # RapidOCR's output holds the tile raster.
                except (PermanentImageError, OCRDeadlineExceeded):
                    raise
                except Exception as exc:
                    logger.warning("그림 글자 읽기 실패: %s", type(exc).__name__)
                if hits:
                    reread = partial(_reread_line, engine, image, scale, deadline=deadline)
                    lines.extend(_reconcile_tiles(hits, original, scale, reread, deadline=deadline))
        except (PermanentImageError, OCRDeadlineExceeded):
            raise
        except Exception as exc:
            logger.warning("그림 글자 읽기 실패: %s", type(exc).__name__)
    return "\n".join(lines)


def _merge(first: str, extra: str) -> str:
    """처음 읽은 글에 없는 줄만 뒤에 붙인다(순서와 기존 글은 그대로 둔다)."""
    seen = {line.strip() for line in first.splitlines()}
    added = [line for line in extra.splitlines() if line.strip() and line.strip() not in seen]
    return "\n".join([first, *added]) if added else first


def _tesseract(images: list[bytes], *, deadline: float | None = None) -> str:
    """3단계 보조 도구: 서버에 tesseract(kor)가 설치되어 있을 때만 쓴다. 없으면 빈 글을 돌려준다."""
    import shutil
    import subprocess
    import tempfile

    if not shutil.which("tesseract"):
        return ""
    out = []
    for data in images:
        check_deadline(deadline)
        stage_deadline = time.monotonic() + 120
        if deadline is not None:
            stage_deadline = min(stage_deadline, deadline)
        hits: list[Detection] = []
        with _prepared_image(data) as (image, original):
            scale = original[0] / image.width, original[1] / image.height
            for tile, box in _image_tiles(image, data, original, stage="tesseract", deadline=deadline):
                with tempfile.NamedTemporaryFile(suffix=".img") as handle:
                    handle.write(tile)
                    handle.flush()
                    remaining = stage_deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    try:
                        run = subprocess.run(
                            ["tesseract", handle.name, "-", "-l", "kor+eng", "--psm", "6", "tsv"],
                            capture_output=True, text=True, timeout=remaining, check=False,
                        )
                    except subprocess.TimeoutExpired as exc:
                        check_deadline(deadline)
                        logger.warning("tesseract 실패: %s", type(exc).__name__)
                        break
                    except (OSError, subprocess.SubprocessError) as exc:
                        logger.warning("tesseract 실패: %s", type(exc).__name__)
                        continue
                    hits.extend(_tesseract_detections(run.stdout, box, scale))
            check_deadline(deadline)
            if max(image.size) <= TILE_SIZE:
                out.extend(hit.text for hit in hits)
            else:
                out.extend(_reconcile_tiles(hits, original, scale, deadline=deadline))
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


def read_until_complete(images: list[bytes], text: str, complete, *, deadline: float | None = None) -> str:
    """사슬 읽기: 처음 읽은 글이 충분하지 않으면(complete가 False) 다음 방법으로 놓친 줄을 보탠다.

    1) 기본 RapidOCR(이미 읽은 text) -> 2) 민감한 RapidOCR(감지 기준 낮춤) -> 3) tesseract(설치되어 있을 때).
    각 단계가 실패해도 앞 단계의 글은 남고, 충분해지면 멈춘다.
    """
    steps = (
        ("민감한 읽기", lambda: read_images(images, sensitive=True, deadline=deadline)),
        ("tesseract", lambda: _tesseract(images, deadline=deadline)),
    )
    for name, step in steps:
        check_deadline(deadline)
        if complete(text):
            break
        try:
            extra = step()
        except (PermanentImageError, OCRDeadlineExceeded):
            raise
        except Exception as exc:
            logger.warning("%s 실패: %s", name, type(exc).__name__)
            continue
        text = _merge(text, extra)
    return text
