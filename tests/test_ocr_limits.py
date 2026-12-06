import hashlib
import shutil
import struct
import subprocess
import zlib
from io import BytesIO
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


def test_large_poster_is_scaled_before_tiling():
    tiles = list(ocr._image_tiles(image_bytes((1200, 12000))))
    assert len(tiles) > 1
    with Image.open(BytesIO(tiles[0])) as tile:
        assert 800 <= tile.width < 1200


def test_width_limit_scales_poster_before_tiling(monkeypatch):
    monkeypatch.setattr(ocr, "OCR_MAX_WIDTH", 1600)
    # Isolate the width rule; the ordinary 12MP rule is tested separately.
    monkeypatch.setattr(ocr, "MAX_IMAGE_PIXELS", 40_000_000)
    tiles = list(ocr._image_tiles(image_bytes((2400, 8000))))
    sizes = []
    for data in tiles:
        with Image.open(BytesIO(data)) as tile:
            sizes.append(tile.size)
    assert len(sizes) == 8
    assert sizes[:2] == [(1480, 1480), (280, 1480)]
    assert sizes[-2:] == [(1480, 1213), (280, 1213)]


def test_unset_width_preserves_existing_tiles(monkeypatch):
    monkeypatch.delenv("SKKU_OCR_MAX_WIDTH", raising=False)
    assert ocr._max_width_from_env() is None
    monkeypatch.setattr(ocr, "OCR_MAX_WIDTH", None)
    data = image_bytes((2400, 8000))
    tiles = list(ocr._image_tiles(data))
    assert len(tiles) == 10
    with Image.open(BytesIO(tiles[0])) as tile:
        assert tile.size == (1480, 1480)
    with Image.open(BytesIO(tiles[1])) as tile:
        assert tile.size == (577, 1480)


@pytest.mark.parametrize("value,expected", [("1600", 1600), ("0", None), ("-1", None), ("x", None)])
def test_width_environment_validation(monkeypatch, value, expected):
    monkeypatch.setenv("SKKU_OCR_MAX_WIDTH", value)
    assert ocr._max_width_from_env() == expected


def test_safety_ceiling_and_bad_format():
    with pytest.raises(ocr.PermanentImageError):
        list(ocr._image_tiles(image_bytes((9000, 9000))))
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
        next(ocr._image_tiles(bytes(payload)))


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
            assert "ocr_inputs=1480x1480," in line and "http" not in line
        return original_load(image)

    monkeypatch.setattr(JpegImagePlugin.JpegImageFile, "load", read_jpeg)
    with Image.open(BytesIO(next(ocr._image_tiles(data)))) as tile:
        assert tile.size == (1480, 1480)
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
    prepared = detector(np.zeros((1560, 120, 3), dtype=np.uint8))
    assert prepared.shape == (1, 3, ocr.DET_MAX_SIDE, 64)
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
        return SimpleNamespace(stdout="공지")

    monkeypatch.setattr(shutil, "which", lambda _command: "/usr/bin/tesseract")
    monkeypatch.setattr(subprocess, "run", run)
    assert ocr._tesseract([image_bytes((120, 3200))]) == "공지\n공지\n공지"
    assert submitted == [(120, 1480), (120, 1560), (120, 480)]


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


