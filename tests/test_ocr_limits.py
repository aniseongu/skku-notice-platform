import hashlib
import shutil
import struct
import subprocess
import zlib
from io import BytesIO
from itertools import pairwise
from types import SimpleNamespace

import httpx
import numpy as np
import pytest
from PIL import Image, JpegImagePlugin
from rapidocr.ch_ppocr_det.utils import DetPreProcess
from rapidocr.inference_engine.onnxruntime.main import OrtInferSession

from skku_notice import ocr
from skku_notice import ocr_collection as job


def image_bytes(size, *, image_format="PNG", mode="RGB", **kwargs):
    with Image.new(mode, size) as image, BytesIO() as output:
        image.save(output, format=image_format, **kwargs)
        return output.getvalue()


def image_tiles(data, stage="rapidocr"):
    with ocr._prepared_image(data) as (image, original):
        yield from ocr._image_tiles(image, data, original, stage=stage)


@pytest.mark.parametrize("size", [(1400, 1400), (1080, 12000), (800, 20001), (20001, 800)])
def test_tiles_cover_original_at_full_scale_with_overlap(size):
    width, height = size
    boxes = list(ocr._tile_boxes(width, height))
    for axis, length in enumerate(size):
        spans = sorted({(box[axis], box[axis + 2]) for box in boxes})
        assert spans[0][0] == 0 and spans[-1][1] == length
        assert all(end - start <= ocr.TILE_SIZE for start, end in spans)
        assert all(first[1] - second[0] == ocr.TILE_OVERLAP for first, second in pairwise(spans))
    assert len(boxes) == len(set(boxes))


def test_decode_budget_depends_on_mode():
    # Pillow's palette image needs one byte per pixel; RGB needs four.
    for mode, accepted in (("P", True), ("RGB", False)):
        with Image.new(mode, (1000, 21000)) as image, BytesIO() as output:
            image.save(output, format="PNG")
            if accepted:
                ocr.validate_image(output.getvalue())
            else:
                with pytest.raises(ocr.PermanentImageError, match="image too large"):
                    ocr.validate_image(output.getvalue())


def test_safety_ceiling_and_bad_format():
    with pytest.raises(ocr.PermanentImageError):
        list(image_tiles(image_bytes((4500, 5000))))
    with pytest.raises(ocr.PermanentImageError):
        ocr.validate_image(b"not an image")


def png_header(size, mode="RGB"):
    payload = bytearray(image_bytes((64, 64), mode=mode))
    payload[16:24] = struct.pack(">II", *size)
    payload[29:33] = struct.pack(">I", zlib.crc32(payload[12:29]))
    return bytes(payload)


def without_decoder(monkeypatch):
    def unexpected_open(*args, **kwargs):
        pytest.fail("decoder opened before header validation")

    monkeypatch.setattr(Image, "open", unexpected_open)


@pytest.mark.parametrize(("size", "mode", "reason"), [
    ((3000, 12000), "RGB", "image too large"),
    ((1, 80_000_000), "1", "extreme_aspect_ratio"),
    ((100, 6001), "1", "extreme_aspect_ratio"),
])
def test_png_header_rejects_excess_work_before_open(monkeypatch, size, mode, reason):
    payload = png_header(size, mode)
    without_decoder(monkeypatch)
    with pytest.raises(ocr.PermanentImageError, match=reason):
        ocr.read_images([payload])


@pytest.mark.parametrize(("mode", "lossless", "chunk"), [
    ("RGB", False, b"VP8 "), ("RGB", True, b"VP8L"), ("RGBA", False, b"VP8X"),
])
def test_webp_canvas_budget_checks_all_header_types_before_open(monkeypatch, mode, lossless, chunk):
    payload = bytearray(image_bytes((64, 64), image_format="WEBP", mode=mode, lossless=lossless))
    assert payload[12:16] == chunk
    ocr.validate_image(bytes(payload))
    if chunk == b"VP8 ":
        payload[26:30] = struct.pack("<HH", 3000, 3000)
    elif chunk == b"VP8L":
        payload[21:25] = struct.pack("<I", 2999 | (2999 << 14))
    else:
        payload[24:30] = (2999).to_bytes(3, "little") * 2
    without_decoder(monkeypatch)
    with pytest.raises(ocr.PermanentImageError, match="image too large"):
        ocr.validate_image(bytes(payload))


@pytest.mark.parametrize(("image_format", "marker_offset", "dimensions"), [
    ("GIF", 6, struct.pack("<HH", 5000, 5000)),
    ("JPEG", 5, struct.pack(">HH", 5000, 5000)),
])
def test_gif_and_progressive_jpeg_are_checked_before_open(
    monkeypatch, image_format, marker_offset, dimensions
):
    payload = bytearray(image_bytes((72, 64), image_format=image_format, progressive=True))
    ocr.validate_image(bytes(payload))
    offset = payload.index(b"\xff\xc2") + marker_offset if image_format == "JPEG" else marker_offset
    payload[offset:offset + 4] = dimensions
    without_decoder(monkeypatch)
    with pytest.raises(ocr.PermanentImageError, match="image too large"):
        ocr.validate_image(bytes(payload))


def test_gif_first_frame_cannot_expand_the_validated_canvas(monkeypatch):
    payload = bytearray(image_bytes((72, 64), image_format="GIF", transparency=0, disposal=2))
    ocr.validate_image(bytes(payload))
    payload[6:10] = struct.pack("<HH", 64, 64)
    without_decoder(monkeypatch)
    with pytest.raises(ocr.PermanentImageError, match="GIF frame exceeds logical screen"):
        ocr.validate_image(bytes(payload))


def test_jpeg_decoder_is_downsampled_and_tile_plan_logged_before_loading(monkeypatch, capsys):
    payload = BytesIO()
    Image.new("RGB", (3000, 12000), "white").save(payload, format="JPEG")
    data = payload.getvalue()
    original_load = JpegImagePlugin.JpegImageFile.load
    loads = []

    def read_jpeg(image):
        if not loads:
            loads.append(image.size)
            line, = capsys.readouterr().out.splitlines()
            assert f"image={hashlib.sha256(data).hexdigest()[:12]}" in line
            assert "original=3000x12000" in line and f"bytes={len(data)}" in line
            assert "ocr_inputs=672x832" in line and "http" not in line
        return original_load(image)

    monkeypatch.setattr(JpegImagePlugin.JpegImageFile, "load", read_jpeg)
    data, box = next(image_tiles(data))
    with Image.open(BytesIO(data)) as tile:
        assert box == (0, 0, 672, 832)
        assert tile.size == (672, 832)
    assert loads == [(1500, 6000)]


@pytest.mark.parametrize("threshold", [3000, 1500])
def test_pillow_decompression_bomb_is_permanent(monkeypatch, threshold):
    data = image_bytes((64, 64))
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", threshold)
    with pytest.raises(ocr.PermanentImageError, match="image too large"):
        ocr.validate_image(data)


def test_installed_rapidocr_bounds_detector_input_and_session_threads():
    config = ocr._engine().cfg
    detector = DetPreProcess(config.Det.limit_side_len, config.Det.limit_type)
    prepared = detector(np.zeros((ocr.TILE_SIZE, 128, 3), dtype=np.uint8))
    assert prepared.shape == (1, 3, ocr.TILE_SIZE, 128)
    assert not config.Global.use_preprocess_img and not config.Global.use_vertical_padding
    options = OrtInferSession._init_sess_opts(config.EngineConfig.onnxruntime)
    assert options.intra_op_num_threads == options.inter_op_num_threads == 1
    assert not options.enable_cpu_mem_arena
    assert config.Rec.rec_batch_num == 1


def test_sensitive_pass_shares_engine_and_restores_thresholds_on_failure(monkeypatch):
    defaults = {"box_thresh": 0.5, "unclip_ratio": 1.6}

    class Engine:
        cfg = SimpleNamespace(Det=defaults.copy())

        def __call__(self, _tile, **params):
            self.update_params(**params)
            if params:
                assert params == ocr.SENSITIVE
                raise RuntimeError("inference failed")
            assert self.cfg.Det == defaults
            return SimpleNamespace(txts=["공지"])

        def update_params(self, **params):
            self.cfg.Det.update(params)

    engine = Engine()
    monkeypatch.setattr(ocr, "_engine", lambda: engine)
    data = image_bytes((60, 60))
    assert ocr.read_images([data], sensitive=True) == ""
    assert ocr.read_images([data]) == "공지"


def test_tesseract_reads_the_same_bounded_tiles(monkeypatch):
    submitted = []

    def run(command, *, timeout, **_kwargs):
        with Image.open(command[1]) as tile:
            submitted.append(tile.size)
        assert 0 < timeout <= 120
        position = len(submitted) - 1
        top = 10 if position == 0 else tile.height - 60
        tsv = ("level\tpage_num\tblock_num\tpar_num\tline_num\tleft\ttop\twidth\theight\ttext\n"
               f"5\t1\t1\t1\t1\t10\t{top}\t40\t20\t공지\n")
        assert command[-1] == "tsv"
        return SimpleNamespace(stdout=tsv)

    monkeypatch.setattr(shutil, "which", lambda _command: "/usr/bin/tesseract")
    monkeypatch.setattr(subprocess, "run", run)
    assert ocr._tesseract([image_bytes((120, 3200))]).splitlines() == ["공지"] * 6
    assert submitted == [(120, box[3] - box[1]) for box in ocr._tile_boxes(120, 3200)]


def test_rapidocr_deadline_discards_partial_tiles(monkeypatch):
    now = 0
    calls = []

    def engine(_tile):
        nonlocal now
        calls.append(now)
        now += 1
        return SimpleNamespace(txts=["공지"])

    monkeypatch.setattr(ocr.time, "monotonic", lambda: now)
    monkeypatch.setattr(ocr, "_engine", lambda: engine)
    with pytest.raises(ocr.OCRDeadlineExceeded):
        ocr.read_images([image_bytes((120, 3200))], deadline=2)
    assert calls == [0, 1]


def test_tesseract_cannot_extend_batch_deadline(monkeypatch):
    now = 10

    def run(_command, *, timeout, **_kwargs):
        nonlocal now
        assert timeout == 3
        now += timeout
        raise subprocess.TimeoutExpired("tesseract", timeout)

    monkeypatch.setattr(ocr.time, "monotonic", lambda: now)
    monkeypatch.setattr(shutil, "which", lambda _command: "/usr/bin/tesseract")
    monkeypatch.setattr(subprocess, "run", run)
    with pytest.raises(ocr.OCRDeadlineExceeded):
        ocr._tesseract([image_bytes((64, 64))], deadline=13)


def test_permanent_skip_is_not_requeued_and_keeps_ready_result():
    import json

    client = job.OCRStore("https://example.supabase.co", "sb_secret_test")
    requests = []
    client.client._transport = httpx.MockTransport(
        lambda request: requests.append(request) or httpx.Response(200, json=[])
    )
    try:
        client.skip_permanently("school/1", "https://www.skku.edu/a", was_ready=False)
        body = json.loads(requests[-1].content)
        assert body["status"] == "failed"
        assert body["last_attempt_at"] == job.PERMANENT_ATTEMPT.isoformat()
        client.skip_permanently("school/1", "https://www.skku.edu/a", was_ready=True)
        assert json.loads(requests[-1].content) == {"last_attempt_at": job.PERMANENT_ATTEMPT.isoformat()}
        client.candidate(job.datetime.now(job.UTC))
        assert "last_attempt_at.lt." in requests[-1].url.params["or"]
    finally:
        client.close()


@pytest.mark.parametrize(("result", "exit_code"), [("skipped", 0), ("failed", 0)])
def test_batch_exit_code(monkeypatch, capsys, result, exit_code):
    class Store:
        def __init__(self, *_args):
            pass

        def discover(self, *, deadline=None):
            pass

        def close(self):
            pass

    monkeypatch.setattr(job, "OCRStore", Store)
    results = iter([result, "idle"])
    monkeypatch.setattr(job, "run_one", lambda *_args, **_kwargs: next(results))
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    assert job.main() == exit_code
    assert "'skipped':" in capsys.readouterr().out


@pytest.mark.parametrize(("outcomes", "exit_code", "status"), [
    (["timeout", "network"], 0, "partial-failure"),
    (["timeout", "network", "http-503"], 1, "all-failed"),
    (["http-404", "not-image", "timeout"], 0, "partial-failure"),
    (["timeout", "network", "http-503", "http-502", "timeout"], 1, "all-failed"),
    (["timeout"], 0, "partial-failure"),
    (["timeout", "received"], 0, "partial-failure"),
    (["received", "received"], 0, "ok"),
    (["too-large", "too-large"], 0, "ok"),
])
def test_real_batch_distinguishes_download_outage(monkeypatch, capsys, outcomes, exit_code, status):
    rows = iter([{"notice_id": f"school/{i}", "image_url": f"https://www.skku.edu/{i}.png"}
                 for i in range(len(outcomes))])

    class Store:
        def __init__(self, *_args):
            pass

        def discover(self, **_kwargs):
            pass

        def candidate(self, _cutoff):
            return next(rows, None)

        def current_image(self, *_args):
            return True

        def start_attempt(self, *_args):
            pass

        def mark(self, *_args, **_kwargs):
            pass

        def skip_permanently(self, *_args, **_kwargs):
            pass

        def cached(self, _digest):
            return False

        def close(self):
            pass

    responses = iter(outcomes)

    def download(*_args, failure, **_kwargs):
        result = next(responses)
        if result == "received":
            return SimpleNamespace(data=b"image")
        if result == "too-large":
            raise job.ImageTooLarge("body")
        failure.append(result)
        return None

    monkeypatch.setattr(job, "OCRStore", Store)
    monkeypatch.setattr(job, "fetch_image", download)
    # Received images with no text still prove that downloading works.
    monkeypatch.setattr(job, "read_images", lambda *_args, **_kwargs: "")
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    assert job.main() == exit_code
    output = capsys.readouterr().out
    assert f"fetch_status={status}" in output
    assert f"'fetch_attempted': {len(outcomes)}" in output




def test_too_many_tiles_is_downscaled_not_rejected(monkeypatch):
    from io import BytesIO

    with Image.new("L", (6500, 6500), 255) as source, BytesIO() as payload:
        source.save(payload, format="PNG")
        data = payload.getvalue()
    assert ocr._tile_count(6500, 6500) > ocr.MAX_TILES
    sizes = []
    monkeypatch.setattr(ocr, "_engine", lambda: object())

    def read_tile(_engine, tile, *, sensitive, deadline):
        with Image.open(BytesIO(tile)) as opened:
            sizes.append(opened.size)
        return SimpleNamespace(txts=["글자"], boxes=None)

    monkeypatch.setattr(ocr, "_read_tile", read_tile)
    ocr.read_images([data])  # No PermanentImageError.
    assert 1 < len(sizes) <= ocr.MAX_TILES
    with ocr._prepared_image(data) as (image, original):
        assert original == (6500, 6500)
        assert ocr._tile_count(*image.size) <= ocr.MAX_TILES
        assert image.size[0] / image.size[1] == pytest.approx(1, abs=0.01)


def test_downscale_keeps_the_extreme_aspect_and_decode_guards():
    with pytest.raises(ocr.PermanentImageError, match="extreme_aspect_ratio"):
        ocr.validate_image(png_header((100, 6001), "1"))
