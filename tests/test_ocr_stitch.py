from io import BytesIO
from types import SimpleNamespace

import pytest
from PIL import Image

from skku_notice import ocr
from skku_notice.ocr import stitch_lines


def box(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


def test_split_line_is_joined_left_to_right():
    boxes = [box(200, 10, 400, 40), box(0, 12, 150, 42)]
    assert stitch_lines(boxes, ["Mon-Fri 9:00 AM", "Working hours:"]) == ["Working hours: Mon-Fri 9:00 AM"]


def test_two_lines_stay_separate_and_ordered():
    boxes = [box(0, 60, 150, 90), box(0, 10, 150, 40), box(170, 62, 300, 92)]
    assert stitch_lines(boxes, ["Program 2026", "Global Internship", "Samsung"]) == [
        "Global Internship", "Program 2026 Samsung"]


def test_far_apart_columns_are_not_merged():
    boxes = [box(0, 10, 100, 40), box(600, 10, 700, 40)]
    assert stitch_lines(boxes, ["left column", "right column"]) == ["left column", "right column"]


def test_korean_and_english_mixed():
    boxes = [box(0, 10, 90, 40), box(110, 8, 220, 38), box(240, 10, 330, 40)]
    assert stitch_lines(boxes, ["Samsung", "Research", "인턴 모집"]) == ["Samsung Research 인턴 모집"]


def test_empty_and_blank_texts_ignored():
    assert stitch_lines([], []) == []
    assert stitch_lines([box(0, 0, 10, 10)], ["  "]) == []


def test_seam_boxes_are_restored_deduplicated_and_read_in_order(monkeypatch):
    (_, first_end), (second_start, _) = ocr._axis_tiles(1400)
    detections = iter([
        ([box(40, 70, 260, 100), box(600, 685, 790, 710), box(200, 790, first_end - 1, 815)],
         ["Left first", "Deadline 2026-12-15", "Work hours 09:00 to"]),
        ([box(290, 66, 570, 96), box(600 - second_start, 685, 790 - second_start, 710),
          box(1, 790, 1267 - second_start, 815)],
         ["Right first", "Deadline 2026-12-15", "09:00 to 18:00"]),
        ([box(600, 685 - second_start, 790, 710 - second_start), box(50, 340, 140, 368)],
         ["Deadline 2026-12-15", "Apply"]),
        ([box(600 - second_start, 685 - second_start, 790 - second_start, 710 - second_start),
          box(340, 340, 510, 368)],
         ["Deadline 2026-12-15", "Apply"]),
    ])

    class Engine:
        use_det = True
        text_score = 0.5

        def __call__(self, data, *, use_det=True):
            self.use_det = use_det
            if not use_det:
                with Image.open(BytesIO(data)) as crop:
                    assert crop.size == (1071, 29)
                return SimpleNamespace(txts=["Work hours 09:00 to 18:00"], scores=[0.99])
            boxes, texts = next(detections)
            return SimpleNamespace(boxes=boxes, txts=texts)

        def update_params(self, *, use_det):
            self.use_det = use_det

    engine = Engine()
    monkeypatch.setattr(ocr, "_engine", lambda: engine)
    with Image.new("RGB", (1400, 1400), "white") as image, BytesIO() as payload:
        image.save(payload, format="PNG")
        text = ocr.read_images([payload.getvalue()])
    assert text.splitlines() == [
        "Left first", "Right first", "Deadline 2026-12-15", "Work hours 09:00 to 18:00", "Apply", "Apply",
    ]
    assert engine.use_det


def test_clipped_suffix_is_discarded_when_the_neighbor_read_the_whole_line():
    hits = [
        ocr.Detection((47, 839, 437, 868), (0, 0, 668, 880), "Work hours / Page 11", 0.95),
        ocr.Detection((412, 840, 439, 871), (412, 0, 1080, 880), "11", 0.98),
    ]
    assert ocr._reconcile_tiles(hits, (1080, 1200), (1, 1)) == ["Work hours / Page 11"]


def test_long_fragments_keep_both_ends_despite_high_overlap():
    hits = [
        ocr.Detection((740, 181, 1084, 213), (416, 0, 1088, 832), "Hourly wage 12500 KRW / Page", 0.97),
        ocr.Detection((832, 181, 1118, 213), (832, 0, 1500, 832), "12500 KRW / Page 12", 0.92),
    ]
    assert ocr._reconcile_tiles(hits, (1500, 6000), (1, 1)) == ["Hourly wage 12500 KRW / Page 12"]


def test_clipped_character_does_not_repeat_the_rest_of_the_overlap():
    hits = [
        ocr.Detection((740, 181, 1084, 213), (416, 0, 1088, 832), "Hourly wage 12500 KRW / Page", 0.97),
        ocr.Detection((832, 181, 1118, 213), (832, 0, 1500, 832), "/age 12500 KRW / Page 12", 0.92),
    ]
    assert ocr._reconcile_tiles(hits, (1500, 6000), (1, 1)) == ["Hourly wage 12500 KRW / Page 12"]


def test_single_tile_preserves_engine_order_and_line_breaks(monkeypatch):
    boxes = [box(230, 10, 340, 40), box(230, 60, 340, 90), box(20, 12, 120, 42)]
    texts = ["right heading", "right body", "left heading"]
    result = SimpleNamespace(boxes=boxes, txts=texts, scores=[0.99] * 3)
    monkeypatch.setattr(ocr, "_engine", lambda: lambda _: result)
    with Image.new("RGB", (400, 120)) as image, BytesIO() as payload:
        image.save(payload, format="PNG")
        assert ocr.read_images([payload.getvalue()]).splitlines() == texts


@pytest.mark.parametrize(("dy", "expected"), [
    (2, ["Apply"]), (10, ["Apply", "Apply"]), (24, ["Apply", "Apply"]),
])
def test_same_text_on_parallel_slanted_lines_is_preserved(dy, expected):
    points = ((550, 40), (780, 110), (775, 128), (545, 58))
    shifted = tuple((x, y + dy) for x, y in points)
    hits = [
        ocr.Detection(ocr._bounds(points), (0, 0, 832, 832), "Apply", 0.98, points),
        ocr.Detection(ocr._bounds(shifted), (512, 0, 1200, 832), "Apply", 0.99, shifted),
    ]
    assert ocr._reconcile_tiles(hits, (1200, 832), (1, 1)) == expected


def test_identical_boxes_with_different_text_are_not_duplicates():
    first = ocr.Detection((550, 10, 750, 30), (0, 0, 832, 832), "Deadline 15", 0.99)
    second = ocr.Detection(first.box, (512, 0, 1200, 832), "Deadline 16", 0.99)
    assert not ocr._is_duplicate(first, second)


@pytest.mark.parametrize(("alternative", "confidence", "expected"), [
    ("Deadline 16 at six", 0.51, "Deadline 15 at six"),
    ("Deadline 16 at six", 0.99, "Deadline 15 at six"),
    ("Apply on Tuesday", 1.0, "Deadline 15 at six"),
    ("Deadline 15 at six.", 1.0, "Deadline 15 at six."),
])
def test_seam_reread_requires_confidence_gain_and_text_agreement(alternative, confidence, expected):
    hits = [
        ocr.Detection((0, 0, 140, 20), (0, 0, 140, 100), "Deadline 15", 0.99),
        ocr.Detection((100, 0, 240, 20), (100, 0, 300, 100), "15 at six", 0.98),
    ]
    assert ocr._reconcile_tiles(hits, (300, 100), (1, 1), lambda _: (alternative, confidence)) == [expected]
