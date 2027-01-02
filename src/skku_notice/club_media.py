"""동아리 모집 글에 올렸다가 버려진 사진을 하루 한 번 지운다.

대상(확정 안 됨, 글 삭제, 계정 삭제)은 DB가 고르고, 객체는 SQL이 아니라 Storage API로 지운다.
"""
from __future__ import annotations

from datetime import datetime, timedelta

BUCKET = "club-media"
STATE_KEY = "media-cleanup"
INTERVAL = timedelta(hours=24)
LIMIT = 500


def cleanup_club_media(store, now: datetime) -> int | None:
    """지운 사진 수. 평소에는 상태 조회 1번, 하루 한 번 요청 3~5번이다. 오류는 호출한 쪽이 삼킨다."""
    if getattr(store, "restricted", False):
        return 0
    if not getattr(store, "storage_available", True):
        print("모집 글 사진 정리 건너뜀 (Storage 미지원)", flush=True)
        return None
    last = store.club_state(STATE_KEY)
    if last is not None and timedelta(0) <= now - last < INTERVAL:
        return 0
    paths = store._request("POST", "rpc/club_media_garbage", json={"p_limit": LIMIT}).json()
    purged = 0
    if paths:
        url = store.client.base_url.copy_with(path=f"/storage/v1/object/{BUCKET}")
        # 지우기에 실패하면 DB 행을 남겨 다음 날 다시 한다.
        store.client.request("DELETE", url, json={"prefixes": paths}).raise_for_status()
        purged = int(store._request("POST", "rpc/club_media_purged", json={"p_paths": paths}).json() or 0)
    store.set_club_state(STATE_KEY, now.isoformat())
    return purged
