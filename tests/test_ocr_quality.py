"""Real-model regressions with generated notice posters and no downloads."""

from pathlib import Path

import pytest
import rapidocr
from PIL import Image, ImageDraw, ImageFont

from skku_notice import ocr


def small_print():
    lines = []
    for index in range(12):
        size = 8 + index % 7
        y = 80 + 102 * index
        lines.append((85, y, size, f"Deadline 2026-12-{10 + index}"))
        fact = (f"Work hours {9 + index % 3}:00 to {16 + index // 3}:00" if index % 2
                else f"Hourly wage {11000 + index * 100} KRW")
        lines.append((625, y, 14 - index % 7, fact))
    return lines


def seam_lines():
    return [
        (30, 70, 24, "FIRST COLUMN ABOVE"),
        (885, 100, 24, "SECOND COLUMN ABOVE"),
        (520, 555, 24, "Deadline 2026-12-15"),
        (50, 650, 22, "Work hours 09:00 to 18:00"),
        (605, 685, 22, "Hourly wage 12500 KRW"),
        (35, 806, 40, "THE APPLICATION DEADLINE IS 2026-12-15 AT SIX PM LOCAL TIME"),
        (40, 1050, 24, "FIRST COLUMN BELOW"),
        (850, 1050, 24, "SECOND COLUMN BELOW"),
    ]


def poster_lines(size, font_size, count):
    width, height = size
    facts = ("Deadline 2026-12-15", "Work hours 09:00 to 18:00", "Hourly wage 12500 KRW")
    return [
        (50 + index % 2 * (width // 2 - 66), 45 + index * (height - 120) // (count - 1),
         font_size, f"{facts[index % 3]} / Page {index + 1}")
        for index in range(count)
    ]


def write_poster(path, size, lines):
    with Image.new("RGB", size, "white") as image:
        draw = ImageDraw.Draw(image)
        for x, y, font_size, text in lines:
            font = ImageFont.truetype("DejaVuSans.ttf", font_size)
            draw.text((x, y), text, font=font, fill="black", anchor="lt")
        image.save(path, quality=85)
    return [text for _, _, _, text in lines]


@pytest.mark.parametrize(("size", "lines"), [
    pytest.param((1400, 1400), small_print(), id="8-to-14px"),
    pytest.param((1400, 1400), seam_lines(), id="seams"),
    pytest.param((1080, 12000), poster_lines((1080, 12000), 21, 12), id="tall"),
    pytest.param((800, 20001), poster_lines((800, 20001), 19, 16), id="over-20000px"),
])
def test_notice_lines_match_once_in_reading_order(tmp_path, size, lines):
    model_dir = Path(rapidocr.__file__).parent / "models"
    if not all((model_dir / name).is_file() for name in (
        "ch_PP-OCRv5_det_mobile.onnx",
        "ch_ppocr_mobile_v2.0_cls_mobile.onnx",
        "korean_PP-OCRv5_rec_mobile.onnx",
    )):
        pytest.skip("OCR models are not cached")
    try:
        ImageFont.truetype("DejaVuSans.ttf", 12)
    except OSError:
        pytest.skip("DejaVu Sans is unavailable")
    path = tmp_path / "poster.png"
    expected = write_poster(path, size, lines)
    actual = ocr.read_images([path.read_bytes()]).splitlines()
    # Preserve every digit and punctuation mark. OCR may vary spacing and case.
    assert ["".join(line.split()).casefold() for line in actual] == [
        "".join(line.split()).casefold() for line in expected
    ]
