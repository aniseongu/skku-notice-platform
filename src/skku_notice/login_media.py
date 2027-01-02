"""Bounded, best-effort mirroring of school-login media; no public URLs or credentials logged."""

import hashlib
import logging
import re
import time
from urllib.parse import unquote, urlsplit

import httpx

from skku_notice import school_rest, skku_login
from skku_notice.fetch import (
    FetchError,
    ImageData,
    ImageTooLarge,
    _check_rest,
    _sniff_image_type,
)

LOGGER = logging.getLogger(__name__)
BUCKET = "login-board-media"
MAX_BYTES = 10 * 1024 * 1024
MAX_BUCKET_BYTES = 800 * 1024 * 1024
MAX_PER_RUN = 20
MIMES = {
    "pdf": "application/pdf", "hwp": "application/x-hwp",
    "hwpx": "application/hwp+zip",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "zip": "application/zip", "png": "image/png", "jpg": "image/jpeg",
    "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp",
}
IMAGE_EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}


def safe_name(name: str) -> str:
    name = unquote(name).replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(c for c in name if c.isprintable() and c not in '/\\').strip(" .")
    name = re.sub(r'[<>:"|?*&#%]', "_", name)
    stem, dot, suffix = name.rpartition(".")
    if dot and len(suffix) <= 8:
        return stem[:199 - len(suffix)] + dot + suffix
    return name[:200] or "file"


def _login_paused() -> bool:
    return skku_login._failed_in_process or time.time() < skku_login._backoff_until()


def _allowed(url: str, hosts: set[str]) -> bool:
    try:
        parsed = urlsplit(url)
        return (parsed.hostname in hosts and not re.search(r"[\x00-\x20\x7f]", url)
                and skku_login._school_host(url))
    except ValueError:
        return False


class _BoundedStream(httpx.SyncByteStream):
    def __init__(self, stream: httpx.SyncByteStream):
        self.stream = stream

    def __iter__(self):
        size = 0
        for chunk in self.stream:
            size += len(chunk)
            if size > MAX_BYTES:
                raise ImageTooLarge("login-media-limit")
            yield chunk

    def close(self):
        self.stream.close()


class MediaSession(skku_login.Session):
    """Borrow the collector's cookies and login state without changing its redirect policy."""

    def __init__(self, session: skku_login.Session, hosts: set[str]):
        self._session = session
        self._client = session._client
        self._media_hosts = hosts

    @property
    def _pending_clear(self):
        return self._session._pending_clear

    @_pending_clear.setter
    def _pending_clear(self, value):
        self._session._pending_clear = value

    def _follow(self, url: str, hops: int = 8, *, stream: bool = False) -> httpx.Response:
        for _ in range(hops):
            if not _allowed(url, self._media_hosts | {skku_login.LOGIN_HOST}):
                raise FetchError("로그인 미디어 주소 거부")
            request = self._client.build_request("GET", url, headers={"Accept-Encoding": "identity"})
            _check_rest(url)
            response = self._client.send(request, stream=stream)
            school_rest.note_status(url, response.status_code, response.headers.get("Retry-After"))
            if not response.is_redirect or not response.headers.get("location"):
                if stream:
                    size = response.headers.get("content-length")
                    if size is not None and (not size.isdecimal() or int(size) > MAX_BYTES):
                        response.close()
                        raise ImageTooLarge("login-media-limit")
                    response.stream = _BoundedStream(response.stream)
                return response
            try:
                url = str(response.url.join(response.headers["location"]))
            finally:
                response.close()
        raise FetchError("로그인 미디어 리디렉션 상한")

    def get_file_bytes(self, url: str, extension: str) -> ImageData | None:
        """Session.get_bytes login flow, allowing only bounded, signature-checked files."""
        if not _allowed(url, self._media_hosts):
            return None
        site = urlsplit(url).hostname or ""
        for _ in range(2):
            response = self._follow(url, stream=True)
            try:
                if urlsplit(str(response.url)).hostname == skku_login.LOGIN_HOST:
                    # An expired or restricted link must not pause both boards after a successful login.
                    if site in skku_login._login_attempted:
                        return None
                    login_url = str(response.url)
                else:
                    result = _read_file(response, extension)
                    if result is not None and self._pending_clear:
                        skku_login._clear_backoff()
                        self._pending_clear = False
                    return result
            finally:
                response.close()
            self._login(login_url, site)
        return None


def _read_file(response: httpx.Response, extension: str) -> ImageData | None:
    response.raise_for_status()
    if response.headers.get("content-encoding", "").strip().lower() not in ("", "identity"):
        return None
    mime = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if mime in {"text/html", "application/xhtml+xml", "image/svg+xml"}:
        return None
    data = bytearray()
    for chunk in response.iter_bytes():
        if len(data) + len(chunk) > MAX_BYTES:
            return None
        data.extend(chunk)
    raw = bytes(data)
    if extension in {"docx", "xlsx", "pptx", "hwpx", "zip"}:
        valid = raw.startswith((b"PK\x03\x04", b"PK\x05\x06"))
    elif extension == "pdf":
        valid = raw.startswith(b"%PDF-")
    elif extension == "hwp":
        valid = raw.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")
    else:
        valid = _sniff_image_type(raw) == MIMES.get(extension)
    return ImageData(raw, MIMES[extension]) if valid else None


class Mirror:
    def __init__(self, store, hosts: set[str], session: skku_login.Session):
        self.store = store
        self.session = MediaSession(session, hosts)
        self.hosts = hosts
        self.left = MAX_PER_RUN
        self.objects: dict[str, int] | None = None

    def storage(self, path: str, **kwargs) -> httpx.Response:
        # NoticeStore validates the origin and obtains its secret from worker environment only.
        url = self.store.client.base_url.copy_with(path=f"/storage/v1/{path}")
        response = self.store.client.request("POST", url, **kwargs)
        response.raise_for_status()
        return response

    def inventory(self) -> dict[str, int]:
        objects: dict[str, int] = {}
        offset = 0
        while True:
            rows = self.storage(f"object/list/{BUCKET}", json={
                "prefix": "", "limit": 1000, "offset": offset,
                "sortBy": {"column": "name", "order": "asc"},
            }).json()
            for row in rows:
                # This bucket contains flat hash paths only. Fail closed on unknown sizes/folders.
                size = row["metadata"]["size"]
                if not isinstance(size, int) or size < 0:
                    raise ValueError("unknown media size")
                objects[row["name"]] = size
            if len(rows) < 1000:
                return objects
            offset += len(rows)

    def process_page(self, rows: list[dict]) -> None:
        # One lookup per page instead of one REST call per historical notice.
        have = {r["id"]: set() for r in rows
                if (r.get("images") or r.get("attachments")) and re.fullmatch(r"[a-z0-9-]+/[0-9]+", r["id"])}
        if not have:
            return
        ids = ",".join(f'"{key}"' for key in have)
        offset = 0
        while True:
            existing = self.store._request("GET", "platform_notice_media", params={
                "notice_id": f"in.({ids})", "select": "notice_id,source_url",
                "order": "notice_id,source_url", "limit": "1000", "offset": str(offset),
            }).json()
            for item in existing:
                have[item["notice_id"]].add(item["source_url"])
            if len(existing) < 1000:
                break
            offset += len(existing)
        for row in rows:
            if self.left <= 0:
                break
            if row["id"] in have:
                self._mirror_notice(row, have[row["id"]])

    def _mirror_notice(self, row: dict, have: set[str]) -> None:
        candidates = [(u, "image", "") for u in row.get("images") or []]
        candidates += [(a["url"], "file", a["name"]) for a in row.get("attachments") or []]
        for url, kind, name in candidates:
            if self.left <= 0:
                break
            if url in have or not _allowed(url, self.hosts):
                continue
            file_name = safe_name(name or urlsplit(url).path)
            extension = file_name.rpartition(".")[2].lower() if "." in file_name else ""
            if kind == "file" and extension not in MIMES:
                continue
            self.left -= 1  # Failed downloads also consume the run budget.
            try:
                if self.objects is None:
                    self.objects = self.inventory()
                if sum(self.objects.values()) >= MAX_BUCKET_BYTES:
                    LOGGER.warning("로그인 미디어 버킷 용량 상한")
                    self.left = 0
                    return
                if kind == "image":
                    media = self.session.get_bytes(url)
                    if media is None or _sniff_image_type(media.data) not in IMAGE_EXTENSIONS:
                        continue
                    mime = _sniff_image_type(media.data)
                    extension = IMAGE_EXTENSIONS[mime]
                    media = ImageData(media.data, mime)
                    file_name = f"image.{extension}"
                else:
                    media = self.session.get_file_bytes(url, extension)
                if media is None or not 0 < len(media.data) <= MAX_BYTES:
                    continue
                path = f"{hashlib.sha256(media.data).hexdigest()[:32]}.{extension}"
                if path not in self.objects:
                    if sum(self.objects.values()) + len(media.data) > MAX_BUCKET_BYTES:
                        LOGGER.warning("로그인 미디어 버킷 용량 상한")
                        continue
                    try:
                        self.storage(f"object/{BUCKET}/{path}", content=media.data,
                                     headers={"Content-Type": media.mime_type, "x-upsert": "false"})
                    except httpx.HTTPStatusError as exc:
                        # Storage also returns HTTP 400 with an internal statusCode 409 for duplicates.
                        # Accept either only after an independent inventory confirms this exact hash path.
                        if exc.response.status_code not in (400, 409):
                            raise
                        self.objects = self.inventory()
                        if path not in self.objects:
                            raise
                    self.objects[path] = len(media.data)
                self.store._request("POST", "platform_notice_media", params={
                    "on_conflict": "notice_id,source_url",
                }, headers={"Prefer": "resolution=ignore-duplicates,return=minimal"}, json={
                    "notice_id": row["id"], "source_url": url, "storage_path": path, "kind": kind,
                    "file_name": file_name, "mime": media.mime_type, "size_bytes": len(media.data),
                })
                have.add(url)
            except Exception:
                if self.objects is None or _login_paused():
                    self.left = 0  # No reliable bucket total or no usable school session.
                self.objects = None  # An upload may have succeeded before a timeout.
                # Neither exception strings nor source URLs are safe log values.
                LOGGER.warning("로그인 미디어 항목 건너뜀")


def mirror_collected_media(store, sources: list[dict]) -> None:
    """One optional stage after body collection, also retries previously unmirrored bodies."""
    try:
        targets = [s for s in sources
                   if s.get("auth") == "skku-login" and not school_rest.resting(s["url"])]
        if not targets or _login_paused():
            return
        ids = [s["id"] for s in targets if re.fullmatch(r"[a-z0-9-]+", s["id"])]
        if not ids:
            return
        hosts = {urlsplit(s["url"]).hostname for s in targets}
        mirror = Mirror(store, hosts, skku_login.shared_session())
        offset = 0
        while mirror.left > 0:
            rows = store._request("GET", "platform_notices", params={
                "source_id": f"in.({','.join(ids)})", "fetched_at": "not.is.null",
                "select": "id,images,attachments", "order": "fetched_at.desc,id.asc",
                "limit": "100", "offset": str(offset),
            }).json()
            mirror.process_page(rows)
            if len(rows) < 100:
                break
            offset += len(rows)
    except Exception:
        LOGGER.warning("로그인 미디어 단계 건너뜀")


def refill_missing_media(store, sources: list[dict],
                         session: skku_login.Session | None = None) -> dict[str, int]:
    """행은 있는데 파일이 없는 것만 학교에서 다시 받아 같은 경로로 채운다(저장소를 옮겨 빈 때 손으로 실행).

    행은 바꾸지 않는다. 경로가 내용 해시라, 학교 파일이 바뀌었으면 올리지 않고 changed로 센다.
    """
    hosts = {urlsplit(s["url"]).hostname for s in sources if s.get("auth") == "skku-login"}
    mirror = Mirror(store, hosts, session or skku_login.shared_session())
    rows: list[dict] = []
    while True:
        page = store._request("GET", "platform_notice_media", params={
            "bucket": f"eq.{BUCKET}", "select": "source_url,storage_path,kind,mime",
            "order": "notice_id,source_url", "limit": "1000", "offset": str(len(rows)),
        }).json()
        rows += page
        if len(page) < 1000:
            break
    have = mirror.inventory()
    missing: dict[str, list[dict]] = {}
    for row in rows:
        if row["storage_path"] not in have:
            missing.setdefault(row["storage_path"], []).append(row)
    result = {"missing": len(missing), "filled": 0, "changed": 0, "failed": 0}
    for path, candidates in missing.items():
        outcome = "failed"
        for row in candidates:   # 같은 파일을 가리키는 행이 여럿이면 하나가 될 때까지만 받는다.
            url = row["source_url"]
            if _login_paused() or school_rest.resting(url) or not _allowed(url, hosts):
                continue
            try:
                media = (mirror.session.get_bytes(url) if row["kind"] == "image"
                         else mirror.session.get_file_bytes(url, path.rpartition(".")[2]))
                if media is None:
                    continue
                if f"{hashlib.sha256(media.data).hexdigest()[:32]}.{path.rpartition('.')[2]}" != path:
                    outcome = "changed"
                    continue
                mirror.storage(f"object/{BUCKET}/{path}", content=media.data,
                               headers={"Content-Type": row["mime"], "x-upsert": "false"})
                outcome = "filled"
                break
            except Exception:
                LOGGER.warning("로그인 미디어 채우기 항목 실패")   # 주소·예외 문구는 남기지 않는다.
        result[outcome] += 1
    return result


def main() -> int:
    import argparse
    import os
    from pathlib import Path

    import yaml

    from skku_notice.scheduled_collection import NoticeStore

    parser = argparse.ArgumentParser()
    parser.add_argument("--refill", action="store_true", required=True)
    parser.parse_args()
    sources = yaml.safe_load(Path("config/sources.yaml").read_text(encoding="utf-8"))["sources"]
    store = NoticeStore(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SECRET_KEY"])
    try:
        result = refill_missing_media(store, sources)
    finally:
        store.close()
    print("로그인 미디어 채우기 " + " ".join(f"{k}={v}" for k, v in result.items()), flush=True)
    return 0 if result["filled"] == result["missing"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
