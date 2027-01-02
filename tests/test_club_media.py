from datetime import UTC, datetime, timedelta

import httpx
import pytest

from skku_notice.club_media import cleanup_club_media
from skku_notice.ocr_collection import OCRStore

NOW = datetime(2026, 12, 24, 3, 0, tzinfo=UTC)


class Store:
    def __init__(self, paths=(), last=None, status=200):
        self.paths, self.last, self.calls, self.saved = list(paths), last, [], None

        def handle(request):
            self.calls.append((request.method, request.url.path, request.read().decode()))
            return httpx.Response(status, json=[])

        self.client = httpx.Client(base_url="https://db.example/rest/v1/",
                                   transport=httpx.MockTransport(handle))

    def club_state(self, key):
        return self.last

    def set_club_state(self, key, stamp):
        self.saved = (key, stamp)

    def _request(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs["json"]))
        body = self.paths if path.endswith("garbage") else len(self.paths)
        return httpx.Response(200, json=body)


def test_deletes_through_storage_api_then_purges_once_a_day():
    store = Store(["a.jpg", "b.webp"])
    assert cleanup_club_media(store, NOW) == 2
    assert [c[:2] for c in store.calls] == [
        ("POST", "rpc/club_media_garbage"), ("DELETE", "/storage/v1/object/club-media"),
        ("POST", "rpc/club_media_purged")]
    assert '"a.jpg"' in store.calls[1][2] and store.saved[0] == "media-cleanup"
    recent = Store(["a.jpg"], last=NOW - timedelta(hours=3))
    assert cleanup_club_media(recent, NOW) == 0 and recent.calls == []


def test_nothing_to_delete_is_one_call_and_failed_delete_keeps_rows():
    empty = Store()
    assert cleanup_club_media(empty, NOW) == 0 and len(empty.calls) == 1 and empty.saved
    broken = Store(["a.jpg"], status=500)
    with pytest.raises(httpx.HTTPStatusError):
        cleanup_club_media(broken, NOW)
    assert broken.saved is None and not any(c[1] == "rpc/club_media_purged" for c in broken.calls)


def test_local_cleanup_skips_storage_and_does_not_mark_complete(capsys):
    store = Store(["a.jpg"])
    store.storage_available = False
    assert cleanup_club_media(store, NOW) is None
    assert store.calls == [] and store.saved is None
    assert "Storage 미지원" in capsys.readouterr().out


def test_ocr_skips_uploaded_club_photos(monkeypatch):
    store = OCRStore.__new__(OCRStore)
    notice = {"id": "club-campus/1", "source_id": "club-campus", "title": "모집",
              "first_seen": "2026-12-24",
              "images": ["https://club-media.invalid/" + "a" * 32 + ".jpg", "https://example.org/p.jpg"],
              "body": None, "_body_loaded": True}
    posted = []
    monkeypatch.setattr(store, "_discover_notices", lambda deadline: [notice], raising=False)
    monkeypatch.setattr(store, "external_source_ids", lambda: set(), raising=False)
    monkeypatch.setattr(store, "duplicate_losers", lambda ids: set(), raising=False)
    monkeypatch.setattr(store, "_request", lambda *a, **k: posted.extend(k["json"]), raising=False)
    store.discover()
    assert [row["image_url"] for row in posted] == ["https://example.org/p.jpg"]
