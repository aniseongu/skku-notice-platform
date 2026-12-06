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
from PIL import Image, JpegImagePlugin, PngImagePlugin
from rapidocr.ch_ppocr_det.utils import DetPreProcess
from rapidocr.inference_engine.onnxruntime.main import OrtInferSession

from skku_notice import ocr
from skku_notice import ocr_collection as job


def image_bytes(size):
    image = Image.new("RGB", size, "white")
    output = BytesIO()
    image.save(output, format="PNG")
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


def test_oversized_png_is_rejected_from_header_before_loading(monkeypatch):
    payload = bytearray(image_bytes((64, 64)))
    payload[16:24] = struct.pack(">II", 3000, 12000)
    payload[29:33] = struct.pack(">I", zlib.crc32(payload[12:29]))

    def unexpected_load(*args, **kwargs):
        pytest.fail("oversized raster was decoded")

    monkeypatch.setattr(PngImagePlugin.PngImageFile, "load", unexpected_load)
    with pytest.raises(ocr.PermanentImageError, match="image too large"):
        next(image_tiles(bytes(payload)))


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


@pytest.mark.parametrize(("result", "exit_code"), [("skipped", 0), ("failed", 1)])
def test_batch_exit_code(monkeypatch, capsys, result, exit_code):
    class Store:
        def __init__(self, *_args):
            pass

        def discover(self):
            pass

        def close(self):
            pass

    monkeypatch.setattr(job, "OCRStore", Store)
    results = iter([result, "idle"])
    monkeypatch.setattr(job, "run_one", lambda *_args, **_kwargs: next(results))
    monkeypatch.setattr(job.time, "sleep", lambda _: None)
    assert job.main() == exit_code
    assert "'skipped':" in capsys.readouterr().out


