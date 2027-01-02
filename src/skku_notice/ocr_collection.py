"""Process a small shared OCR queue independently of notice collection."""

import hashlib
import os
import re
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

import yaml

from skku_notice import aibootcamp, med, pharm, school_gateway, school_rest, startup, tollgate
from skku_notice.board_probe import BoardProbeError, fetch_shared_image
from skku_notice.fetch import (
    EXTERNAL_IMAGE_HOSTS,
    FetchError,
    ImageTooLarge,
    _auth_hosts,
    _external_source_hosts,
    _source_hosts,
    fetch_detail,
    fetch_image,
)
from skku_notice.grad_intern_facts import lacks_key_facts, lacks_work_hours
from skku_notice.ocr import (
    OCRDeadlineExceeded,
    PermanentImageError,
    check_deadline,
    read_images,
    read_until_complete,
)
from skku_notice.parse import tollgate_embedded_image
from skku_notice.scheduled_collection import RESTRICTED_EXIT, NoticeStore, StoreError, SupabaseRestricted
from skku_notice.skku_login import LOGIN_HOST

_LETTERS = re.compile(r"[0-9A-Za-z가-힣]")


def has_readable_text(body: object) -> bool:
    """본문에 읽을 글자가 있는지. 줄표(—)만 있는 자소설닷컴 본문은 글자가 없는 것으로 보고 그림을 읽는다."""
    return isinstance(body, str) and len(_LETTERS.findall(body)) >= 3


INTERN_TITLE = re.compile(r"인턴|현장\s*실습")


def wants_image_text(notice: dict, external_ids: set[str]) -> bool:
    """그림 글자를 읽을 공지인지. 본문에 글자가 없으면 읽는다.

    인턴 공고는 본문에 회사 이름·근무 기간·하는 일이 모자라면 읽는다.
    """
    body = notice.get("body")
    if not has_readable_text(body):
        return True
    title = str(notice.get("title") or "")
    source_id = str(notice.get("source_id") or "")
    intern = source_id in external_ids or bool(INTERN_TITLE.search(title))
    return intern and lacks_key_facts(title, body if isinstance(body, str) else "")


# 글이 아닌 그림(회사 로고 등)은 내려받지 않고 바로 영구 건너뜀으로 둔다.
# 행은 남겨야 DB 대기 조건(least(images, 3))의 개수가 맞는다.
NON_CONTENT_IMAGE_PATHS = ("/business_employment_companies/",)


def is_non_content_image(url: str) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    return any(marker in parsed.path for marker in NON_CONTENT_IMAGE_PATHS)


# One suspect response can be a temporary login/error page. Keep the attempt time
# and encode its kind in reserved microseconds, without changing queue ordering or
# priority/cache columns. Normal attempts use whole seconds (see run_one).
# A second identical observation at least 24 hours later confirms a permanent skip.
# PostgreSQL/PostgREST must preserve microseconds; losing them safely loses evidence.
# Legacy timestamps can theoretically collide with one of these three markers.
FETCH_FAILURE_MARKERS = {"not-image": 912341, "http-404": 912342, "http-410": 912343}
PERMANENT_FETCH_FAILURES = frozenset({"content-encoding"})


def confirmed_fetch_failure(previous: str | None, now: datetime, kind: str) -> bool:
    try:
        attempted = datetime.fromisoformat(previous) if previous else None
        return bool(attempted and attempted.tzinfo is not None
                    and attempted.microsecond == FETCH_FAILURE_MARKERS[kind]
                    and now - attempted >= timedelta(hours=24))
    except (TypeError, ValueError):
        return False


def log_permanent(digest: str, reason: str) -> None:
    print(f"OCR permanent skip: image={digest[:12]} {reason}", flush=True)


ENGINE_VERSION = "rapidocr-3.10.0-ppocrv5-korean-tiled-v3"
READY_RECHECK_EXTRA = timedelta(days=6)   # 기본 24시간에 더해 일주일
PERMANENT_ATTEMPT = datetime.max.replace(tzinfo=UTC)
BATCH_SECONDS = 630  # 70% of TimeoutStartSec=900 in skku-notice-ocr.service.


def allowed_image_url(url: str, *, shared: bool) -> bool:
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        if med.HOST in parsed.netloc.lower():
            return not shared and med.is_image(parsed) and not re.search(r"[\x00-\x20\x7f]", url)
        if pharm.HOST in parsed.netloc.lower():
            return not shared and pharm.is_image(parsed) and not re.search(r"[\x00-\x20\x7f]", url)
        if startup.related(parsed):
            return not shared and startup.is_image(url)
        if host == aibootcamp.HOST:
            return not shared and aibootcamp.is_image(parsed)
        if host == tollgate.HOST:
            return not shared and (tollgate.is_file(parsed) or tollgate.is_embedded(parsed))
        hosts = set() if shared else (_source_hosts() - _external_source_hosts()) | EXTERNAL_IMAGE_HOSTS
        return (parsed.scheme == "https" and bool(host) and parsed.username is None
                and parsed.password is None and parsed.port in (None, 443)
                and (not shared or not parsed.fragment)
                and (host.endswith(".skku.edu") or shared and host == "skku.edu" or host in hosts))
    except ValueError:
        return False


def skips_as_duplicate(store: "OCRStore", notice: dict) -> bool:
    """같은 글을 먼저 감지한 다른 글이 있고 본문에 읽을 글자가 있으면 그림 글자를 읽지 않는다.

    메모리와 키 호출을 아끼려는 것이다. 본문이 비어 있는 글은 그림이 곧 내용이라 건너뛰지 않는다."""
    return has_readable_text(notice.get("body")) and store.is_duplicate_loser(str(notice.get("id") or ""))


def image_resting(url: str) -> bool:
    """지금 요청할 수 없는 그림인지. 로그인 서버가 쉬면 로그인 게시판 그림도 함께 쉰다."""
    if school_rest.resting(url):
        return True
    return urlsplit(url).hostname in _auth_hosts() and school_rest.resting(f"https://{LOGIN_HOST}/")


def resting_image_filters() -> list[str]:
    """쉬는 호스트의 그림을 후보 조회에서 빼는 PostgREST 조건."""
    hosts = set(school_rest.resting_hosts())
    if school_rest.resting(f"https://{LOGIN_HOST}/"):
        hosts |= _auth_hosts()
    filters = [f'image_url.not.like."https://{host}/*"' for host in sorted(hosts)
               if host != school_rest.SCHOOL_WIDE]
    if school_rest.SCHOOL_WIDE in hosts:
        # 현장실습지원센터는 쉼 대상이 아니라 남긴다.
        exempt = ",".join(f'image_url.like."https://{host}/*"' for host in sorted(school_rest.EXEMPT_HOSTS))
        filters.append(f'or(image_url.not.like."https://{school_rest.SCHOOL_WIDE}/*",{exempt})')
    return filters


class OCRStore(NoticeStore):
    _external_ids: set[str] | None = None
    _linkareer_resting: bool | None = None

    def linkareer_resting(self) -> bool:
        """수집이 linkareer를 쉬는 중인지. 모르면 쉬는 것으로 본다. 한 실행에 한 번만 읽는다."""
        if self._linkareer_resting is None:
            try:
                until = self.rest_until("linkareer-intern")
                self._linkareer_resting = until is not None and datetime.now(UTC) < until
            except StoreError:
                self._linkareer_resting = True
        return self._linkareer_resting

    def duplicate_losers(self, notice_ids: list[str]) -> set[str]:
        """dup_loser가 참인 글 번호를 한 번에(글마다 호출하지 않는다). 함수가 없으면 하나씩 묻는다."""
        ids = sorted(set(notice_ids))
        if not ids:
            return set()
        try:
            found: set[str] = set()
            for offset in range(0, len(ids), 200):
                found |= set(self._request(
                    "POST", "rpc/dup_losers", json={"p_ids": ids[offset:offset + 200]}).json())
            return found
        except StoreError as exc:
            # 함수가 없는 환경만 하나씩 묻는다. 일시 오류·402는 그대로 올린다.
            if not exc.missing_function:
                raise
            return {i for i in ids if self.is_duplicate_loser(i)}
        except (ValueError, TypeError):
            return {i for i in ids if self.is_duplicate_loser(i)}

    def is_duplicate_loser(self, notice_id: str) -> bool:
        """DB 함수 dup_loser. 함수가 아직 없는 환경이면 건너뛰지 않는다."""
        try:
            return self._request("POST", "rpc/dup_loser", json={"p_id": notice_id}).json() is True
        except StoreError:
            return False

    def _discover_notices(self, deadline: float | None) -> list[dict]:
        """그림을 읽을 후보 공지(본문 제외). 본문에 읽을 글자가 있는지는 DB가 `readable`로 알려 준다."""
        try:
            rows = self._request("POST", "rpc/ocr_discover_notices", json={"p_limit": 100}).json()
            if isinstance(rows, list):
                return [row for row in rows if isinstance(row, dict)]
        except StoreError as exc:
            # 함수가 없는 환경만 예전 조회로 되돌린다. 시간 초과·5xx·402는 이 실행에서 그대로 실패시킨다.
            if not exc.missing_function:
                raise
        except ValueError:
            pass
        # DB 함수가 아직 없으면 예전처럼 본문째 읽는다.
        columns = "id,source_id,title,images,body,first_seen"
        notices = self._request(
            "GET",
            "platform_notices",
            params={"select": columns, "order": "posted_on.desc,id.desc", "limit": "100"},
        ).json()
        check_deadline(deadline)
        try:
            recently_fetched = self._request("GET", "platform_notices", params={
                "select": columns, "fetched_at": "not.is.null", "images": "neq.[]",
                "order": "fetched_at.desc,id.desc", "limit": "100",
            }).json()
            by_id = {notice["id"]: notice for notice in notices}
            by_id.update({notice["id"]: notice for notice in recently_fetched})
            notices = list(by_id.values())
        except SupabaseRestricted:
            raise
        except StoreError:
            pass
        for notice in notices:
            notice["readable"] = has_readable_text(notice.get("body"))
            notice["_body_loaded"] = True
        return notices

    def _bodies(self, notice_ids: list[str]) -> dict[str, str | None]:
        bodies: dict[str, str | None] = {}
        for offset in range(0, len(notice_ids), 100):
            ids = ",".join(f'"{i}"' for i in notice_ids[offset:offset + 100])
            rows = self._request("GET", "platform_notices",
                                 params={"id": f"in.({ids})", "select": "id,body"}).json()
            bodies.update({row["id"]: row.get("body") for row in rows})
        return bodies

    def discover(self, *, deadline: float | None = None) -> None:
        check_deadline(deadline)
        # A newly subscribed board can contain older posts outside the 100
        # newest by posting date. The DB function includes recently fetched image notices too.
        notices = self._discover_notices(deadline)
        check_deadline(deadline)
        external_ids = self.external_source_ids()
        # 본문에 읽을 글자가 없으면 그림을 읽는다. 글자가 있어도 인턴 공고만 본문을 봐야 한다.
        # 본문은 그런 인턴 공고에 한해서만 읽는다.
        need_body = [
            n["id"] for n in notices
            if n.get("readable") and not n.get("_body_loaded") and (
                n.get("source_id") in external_ids or INTERN_TITLE.search(str(n.get("title") or "")))
        ]
        if need_body:
            check_deadline(deadline)
            bodies = self._bodies(need_body)
            gone = {i for i in need_body if i not in bodies}   # 읽는 사이 지워진 글
            notices = [n for n in notices if n["id"] not in gone]
            for notice in notices:
                if notice["id"] in bodies:
                    notice["body"] = bodies[notice["id"]]
        for notice in notices:
            if not notice.get("_body_loaded") and "body" not in notice:
                # 읽을 글자가 있는 인턴 아닌 공지는 판단에 본문이 필요 없다(항상 그림을 읽지 않는다).
                # 글자가 없는 공지는 그림을 읽는다. 둘 다 has_readable_text만 쓰는 자리표시자로 채운다.
                notice["body"] = "읽을 글자 있음" if notice.get("readable") else None
        wanting = []
        for notice in notices:
            check_deadline(deadline)
            if wants_image_text(notice, external_ids):
                wanting.append(notice)
        losers = self.duplicate_losers(
            [n["id"] for n in wanting if has_readable_text(n.get("body"))])
        rows = []
        for notice in wanting:
            check_deadline(deadline)
            if notice["id"] in losers:
                continue
            images = notice.get("images")
            if not isinstance(images, list):
                continue
            for url in images[:3]:
                # 올린 모집 글 사진(club-media.invalid)은 비공개 버킷에만 있어 받을 수 없다.
                if isinstance(url, str) and 0 < len(url) <= 2048 and not url.startswith("https://club-media.invalid/"):
                    rows.append(
                        {
                            "notice_id": notice["id"],
                            "image_url": url,
                            # 성균관대 공지 그림을 먼저(0), 외부 인턴 공고는 뒤(1). 사용자 규칙 2026-12-05.
                            "priority": 1 if notice.get("source_id") in external_ids else 0,
                            "notice_seen_at": notice.get("first_seen"),
                        }
                    )
        if rows:
            # Update priority without resetting status, hashes or attempt timestamps.
            check_deadline(deadline)
            self._request(
                "POST",
                "platform_notice_images",
                params={"on_conflict": "notice_id,image_url"},
                json=rows,
                headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            )

    def candidate(self, cutoff: datetime) -> dict | None:
        # 쉬는 학교 호스트의 그림은 시도 시각을 남기지 않고 그대로 두었다가 쉼이 끝나면 읽는다.
        skip = resting_image_filters()
        row = self._candidate(cutoff, {"and": f"({','.join(skip)})"} if skip else None)
        # 그림 차례가 linkareer일 때만 쉼 상태를 읽는다. 쉬는 중이면 그 그림은 그대로 두고 다음 것을 고른다.
        if row and row["notice_id"].startswith("linkareer-intern/") and self.linkareer_resting():
            skip.append("notice_id.not.like.linkareer-intern/*")
            return self._candidate(cutoff, {"and": f"({','.join(skip)})"})
        return row

    def _candidate(self, cutoff: datetime, extra: dict[str, str] | None = None) -> dict | None:
        rows = self._request(
            "GET",
            "platform_notice_images",
            params={
                "select": "notice_id,image_url,status,content_sha256,last_attempt_at",
                # 이미 읽은 그림은 일주일에 한 번만 바뀌었는지 본다.
                # 매일 확인할 때는 하루 800장 넘게 다시 받아 전송량을 썼다(2027-01-02).
                "or": (f"(last_attempt_at.is.null,"
                       f"and(status.neq.ready,last_attempt_at.lt.{cutoff.isoformat()}),"
                       f"last_attempt_at.lt.{(cutoff - READY_RECHECK_EXTRA).isoformat()})"),
                "order": "priority.asc,last_attempt_at.asc.nullsfirst,notice_seen_at.desc.nullslast",
                "limit": "1",
                **(extra or {}),
            },
        ).json()
        return rows[0] if rows else None

    def external_source_ids(self) -> set[str]:
        # 한 실행 안에서 바뀌지 않으므로 한 번만 읽는다.
        if self._external_ids is None:
            rows = self._request(
                "GET", "platform_sources", params={"select": "id", "external": "eq.true"}).json()
            self._external_ids = {
                row["id"] for row in rows if isinstance(row, dict) and isinstance(row.get("id"), str)}
        return self._external_ids

    def current_image(self, notice_id: str, image_url: str) -> bool:
        rows = self._request(
            "GET",
            "platform_notices",
            params={
                "id": f"eq.{notice_id}",
                "select": "id,images,body,title,source_id",
                "limit": "1",
            },
        ).json()
        return bool(rows and wants_image_text(rows[0], self.external_source_ids())
                    and not skips_as_duplicate(self, rows[0])
                    and isinstance(rows[0].get("images"), list) and image_url in rows[0]["images"])

    def notice_row(self, notice_id: str) -> dict | None:
        rows = self._request(
            "GET", "platform_notices",
            params={"id": f"eq.{notice_id}", "select": "title,body,source_id", "limit": "1"},
        ).json()
        return rows[0] if rows and isinstance(rows[0], dict) else None

    def remove_image(self, notice_id: str, image_url: str) -> None:
        self._request(
            "DELETE",
            "platform_notice_images",
            params={
                "notice_id": f"eq.{notice_id}",
                "image_url": f"eq.{image_url}",
            },
        )

    def start_attempt(self, notice_id: str, image_url: str, now: datetime) -> None:
        self._request(
            "PATCH",
            "platform_notice_images",
            params={"notice_id": f"eq.{notice_id}", "image_url": f"eq.{image_url}"},
            json={"last_attempt_at": now.isoformat()},
        )

    def defer_attempt(self, notice_id: str, image_url: str, now: datetime, previous: str | None) -> None:
        self._request(
            "PATCH",
            "platform_notice_images",
            params={"notice_id": f"eq.{notice_id}", "image_url": f"eq.{image_url}",
                    "last_attempt_at": f"eq.{now.isoformat()}"},
            json={"last_attempt_at": previous},
        )

    def cached(self, digest: str) -> bool:
        rows = self._request(
            "GET",
            "platform_ocr_cache",
            params={
                "content_sha256": f"eq.{digest}",
                "engine_version": f"eq.{ENGINE_VERSION}",
                "select": "content_sha256",
                "limit": "1",
            },
        ).json()
        return bool(rows)

    def save_cache(self, digest: str, text: str) -> None:
        self._request(
            "POST",
            "platform_ocr_cache",
            params={"on_conflict": "content_sha256,engine_version"},
            json=[{"content_sha256": digest, "engine_version": ENGINE_VERSION, "extracted_text": text}],
            headers={"Prefer": "resolution=ignore-duplicates,return=minimal"},
        )

    def mark(
        self, notice_id: str, image_url: str, now: datetime, digest: str | None, *, was_ready: bool
    ) -> None:
        values = {"last_attempt_at": now.isoformat()}
        # A temporary download/inference failure must not discard the last good OCR result.
        if digest or not was_ready:
            values.update(
                {
                    "status": "ready" if digest else "failed",
                    "content_sha256": digest,
                    "engine_version": ENGINE_VERSION if digest else None,
                }
            )
        self._request(
            "PATCH",
            "platform_notice_images",
            params={
                "notice_id": f"eq.{notice_id}",
                "image_url": f"eq.{image_url}",
            },
            json=values,
        )

    def skip_permanently(self, notice_id: str, image_url: str, *, was_ready: bool) -> None:
        values = {"last_attempt_at": PERMANENT_ATTEMPT.isoformat()}
        if not was_ready:
            values.update({"status": "failed", "content_sha256": None, "engine_version": None})
        self._request("PATCH", "platform_notice_images", params={
            "notice_id": f"eq.{notice_id}", "image_url": f"eq.{image_url}",
        }, json=values)


def deepen(
    store: "OCRStore", notice_id: str, images: list[bytes], text: str, *, deadline: float | None = None
) -> str:
    """인턴 공고인데 회사·기간·업무나 근무 시간이 아직 안 읽혔으면 더 꼼꼼한 방법으로 놓친 줄을 보탠다."""
    notice = store.notice_row(notice_id) if hasattr(store, "notice_row") else None
    if not notice:
        return text
    title = str(notice.get("title") or "")
    body = notice["body"] if isinstance(notice.get("body"), str) else ""
    if not (notice.get("source_id") in store.external_source_ids() or INTERN_TITLE.search(title)):
        return text

    def complete(current: str) -> bool:
        combined = f"{body}\n{current}"
        return not (lacks_key_facts(title, combined) or lacks_work_hours(title, combined))

    return read_until_complete(images, text, complete, deadline=deadline)


def run_one(
    store: OCRStore,
    user_agent: str,
    now: datetime,
    *,
    discover: bool = True,
    deadline: float | None = None,
    first_in_run: bool = True,
    fetch_stats: dict[str, int] | None = None,
) -> str:
    """Process one due image, optionally discovering recent images first."""
    # Reserve fractional seconds for suspect fetch evidence, including ready rows
    # whose previous good cache must survive a temporary fetch failure.
    now = now.replace(microsecond=0)

    def count_fetch(*, failed: bool = False) -> None:
        if fetch_stats is not None:
            fetch_stats["fetch_failed" if failed else "fetch_attempted"] += 1

    def postpone() -> str:
        # 창구로는 못 받는 크기다. 실패로 적지 않고(이번 시도 시각만 남음) 직접 연결이 되면 읽는다.
        if fetch_stats is not None:
            fetch_stats["fetch_attempted"] -= 1
        return "postponed"

    try:
        if discover:
            store.discover(deadline=deadline)
        check_deadline(deadline)
    except OCRDeadlineExceeded:
        return "deferred"
    candidate = store.candidate(now - timedelta(hours=24))
    if not candidate:
        return "idle"
    notice_id, image_url = candidate["notice_id"], candidate["image_url"]
    was_ready = candidate.get("status") == "ready"
    if not store.current_image(notice_id, image_url):
        store.remove_image(notice_id, image_url)
        return "stale"
    if deadline is not None and time.monotonic() >= deadline:
        return "deferred"
    # Persist the 24-hour retry delay before any download or decode. The queue
    # currently has no counter to distinguish repeated kills from normal retries.
    store.start_attempt(notice_id, image_url, now)
    started = time.monotonic()
    url_digest = hashlib.sha256(image_url.encode()).hexdigest()
    if is_non_content_image(image_url):
        store.skip_permanently(notice_id, image_url, was_ready=was_ready)
        log_permanent(url_digest, "non-content image")
        return "skipped"
    if not allowed_image_url(image_url, shared=notice_id.startswith("shared-")):
        store.skip_permanently(notice_id, image_url, was_ready=was_ready)
        log_permanent(url_digest, "image URL not allowed")
        return "skipped"
    # 외부 인턴 공고의 그림도 읽는다. 허용 목록의 공개 이미지 호스트만 열린다(fetch.EXTERNAL_IMAGE_HOSTS).
    if notice_id.startswith("shared-"):
        count_fetch()
        try:
            image_data = fetch_shared_image(image_url)
        except (BoardProbeError, FetchError) as exc:
            if isinstance(exc.__cause__, school_gateway.TooLarge):
                return postpone()
            image_data = None
    elif (embedded := tollgate.embedded_hash(urlsplit(image_url))) is not None:
        # 본문에 data: 주소로 붙은 그림: 원문 쪽을 다시 읽어 내용 해시가 같은 그림을 꺼낸다.
        count_fetch()
        try:
            page = fetch_detail(image_url.split("#", 1)[0], user_agent, 20)
            image_data = tollgate_embedded_image(page, embedded)
        except (FetchError, ValueError):
            image_data = None
    else:
        reasons: list[str] = []
        count_fetch()
        try:
            image = fetch_image(image_url, user_agent, allow_external=True, raise_too_large=True,
                                failure=reasons)
        except ImageTooLarge:
            store.skip_permanently(notice_id, image_url, was_ready=was_ready)
            log_permanent(url_digest, "file too large")
            return "skipped"
        image_data = image.data if image else None
        if image is None:
            reason = reasons[0] if reasons else "error"
            if reason == "gateway-too-large":
                return postpone()
            if reason in PERMANENT_FETCH_FAILURES:
                store.skip_permanently(notice_id, image_url, was_ready=was_ready)
                log_permanent(url_digest, f"fetch {reason}")
                return "skipped"
            print(f"OCR fetch failed: image={url_digest[:12]} reason={reason}", flush=True)
            if reason in FETCH_FAILURE_MARKERS:
                # 404·410·그림 아님은 이 그림 하나의 문제라 받기 장애(exit 1) 판단에 세지 않는다.
                if confirmed_fetch_failure(candidate.get("last_attempt_at"), now, reason):
                    store.skip_permanently(notice_id, image_url, was_ready=was_ready)
                    log_permanent(url_digest, f"fetch {reason} confirmed after 24h")
                    return "skipped"
                # Round upward so the marker never predates the supplied attempt
                # time. Candidate's existing 24h cutoff remains unchanged.
                checkpoint = (now + timedelta(seconds=1)).replace(
                    microsecond=FETCH_FAILURE_MARKERS[reason])
                store.mark(notice_id, image_url, checkpoint, None, was_ready=was_ready)
                print(f"OCR fetch retry: image={url_digest[:12]} reason={reason} "
                      f"wait={'7d' if was_ready else '24h'}", flush=True)
                return "failed"
    if image_data is None and image_resting(image_url):
        # 요청을 못 한 것이지 그림의 실패가 아니다. 시도 기록을 되돌려 쉼이 끝나면 바로 읽는다.
        store.defer_attempt(notice_id, image_url, now, candidate.get("last_attempt_at"))
        return "deferred"
    if image_data is None:
        count_fetch(failed=True)
    try:
        check_deadline(deadline)
        if image_data is None:
            store.mark(notice_id, image_url, now, None, was_ready=was_ready)
            return "failed"
        digest = hashlib.sha256(image_data).hexdigest()
        # A ready row retains its previous successful cache when its bytes match.
        if was_ready and candidate.get("content_sha256") == digest:
            return "cached"
        if store.cached(digest):
            store.mark(notice_id, image_url, now, digest, was_ready=was_ready)
            return "cached"
        text = read_images([image_data], deadline=deadline)
        if text:
            text = deepen(store, notice_id, [image_data], text, deadline=deadline)
        check_deadline(deadline)
    except OCRDeadlineExceeded:
        # An image that alone exhausts the run budget would otherwise be retried first every run
        # and starve the queue: keep its attempt time so it waits the normal 24 hours.
        remaining = deadline - started if deadline is not None else BATCH_SECONDS
        alone = (
            time.monotonic() - started >= 0.9 * BATCH_SECONDS
            or (first_in_run and remaining >= 0.5 * BATCH_SECONDS)
        )
        if alone:
            print(f"OCR image={url_digest[:12]} exceeded the run budget alone; "
                  f"waits {'7d' if was_ready else '24h'}", flush=True)
        else:
            store.defer_attempt(notice_id, image_url, now, candidate.get("last_attempt_at"))
        return "deferred"
    except PermanentImageError as exc:
        store.skip_permanently(notice_id, image_url, was_ready=was_ready)
        log_permanent(digest, f"{exc} bytes={len(image_data)} ocr_inputs=none")
        return "skipped"
    if not text or len(text.encode("utf-8")) > 1_000_000:
        # 같은 그림은 다시 읽어도 결과가 같다(글자 없는 사진, 지나치게 긴 결과).
        # 일시 실패가 아니라 영구 건너뛰기다.
        store.skip_permanently(notice_id, image_url, was_ready=was_ready)
        log_permanent(digest, "no text" if not text else "result too long")
        return "skipped"
    store.save_cache(digest, text)
    store.mark(notice_id, image_url, now, digest, was_ready=was_ready)
    return "processed"


def run_batch(store: OCRStore, user_agent: str, now: datetime, *, limit: int = 5) -> dict[str, int]:
    """Process a bounded batch while reusing the initialized OCR engine."""
    deadline = time.monotonic() + BATCH_SECONDS
    counts = {"processed": 0, "cached": 0, "failed": 0, "skipped": 0, "stale": 0, "deferred": 0,
              "fetch_attempted": 0, "fetch_failed": 0}
    try:
        store.discover(deadline=deadline)
    except OCRDeadlineExceeded:
        return counts
    for index in range(min(5, max(0, limit))):
        delay = 1.5 if index else 0
        if time.monotonic() + delay >= deadline:
            break
        if delay:
            time.sleep(delay)
        result = run_one(store, user_agent, now, discover=False, deadline=deadline,
                         first_in_run=index == 0, fetch_stats=counts)
        if result == "idle":
            break
        counts[result] = counts.get(result, 0) + 1
        if result == "deferred":
            break
    return counts


def main() -> int:
    store = None
    school_rest.reset()
    try:
        settings = yaml.safe_load(Path("config/sources.yaml").read_text(encoding="utf-8"))
        store = OCRStore(os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SECRET_KEY", ""))
        try:
            counts = run_batch(store, settings["user_agent"], datetime.now(UTC))
        finally:
            store.close()
    except Exception as exc:
        if store is not None and getattr(store, "restricted", False):
            return RESTRICTED_EXIT   # 402: 실패(75)로 끝내 OnSuccess 연쇄를 멈춘다
        print(f"OCR worker failed: {type(exc).__name__}", flush=True)
        return 1
    if getattr(store, "restricted", False):
        return RESTRICTED_EXIT
    # Safety rejections (size/encoding) are intentional skips, not transport failures.
    # 일시 실패(시간 초과·연결·5xx)만 세고 3건 이상이 모두 실패했을 때만 장애로 본다.
    # 한두 건은 거짓 경고가 된다.
    outage = counts["fetch_attempted"] >= 3 and counts["fetch_failed"] == counts["fetch_attempted"]
    fetch_status = "all-failed" if outage else "partial-failure" if counts["fetch_failed"] else "ok"
    print(f"OCR worker: {counts} fetch_status={fetch_status} exit={int(outage)}", flush=True)
    return int(outage)


if __name__ == "__main__":
    raise SystemExit(main())
