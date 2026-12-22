"""Collect shared school notices into Supabase, independently of users."""

import os
import re
import sys
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import yaml

from skku_notice import aibootcamp, everytime, jasoseol_relay, startup
from skku_notice import clubs as club_directory
from skku_notice.board_probe import BoardProbeError, fetch_shared_page, probe_board
from skku_notice.byok_crypto import ByokCryptoError
from skku_notice.deadline import KST, extract_deadline
from skku_notice.fetch import (
    FetchError,
    fetch_detail,
    fetch_detail_stdlib,
    fetch_json_post,
    fetch_json_post_stdlib,
    fetch_list,
)
from skku_notice.jobs import (
    COLLECTORS,
    EXTERNAL_DETAIL_WINDOW,
    EXTERNAL_DETAILS_PER_RUN,
    LK_API,
    LK_DETAIL,
    LK_HEADERS,
    parse_job_detail,
    parse_linkareer_detail,
    pick_detail_numbers,
    skku_career_list,
)
from skku_notice.login_media import mirror_collected_media
from skku_notice.parse import ParseError, parse_detail, parse_list


class StoreError(RuntimeError):
    """A public notice store operation failed without exposing credentials."""

    def __init__(self, message: str, sqlstate: str | None = None, *, missing_function: bool = False):
        super().__init__(message)
        self.sqlstate = sqlstate if isinstance(sqlstate, str) and sqlstate in SQLSTATES else None
        # DB 함수(rpc)가 없어서 난 오류(404, PGRST202, 42883). 옛 조회로 되돌릴 때만 쓴다.
        self.missing_function = missing_function


RESTRICTED_EXIT = 75   # EX_TEMPFAIL: 402 뒤에는 실패로 끝내 OnSuccess 연쇄를 멈추고 유닛을 failed로 보인다.


class SupabaseRestricted(StoreError):
    """Supabase answered 402 (plan restriction). Further requests are pointless until it is lifted."""


# 본문 없이 비교·고르기만 할 때 읽는 열(공지 한 행이 본문·HTML·첨부·그림 때문에 크다).
LIGHT_NOTICE_COLUMNS = (
    "id,source_id,article_no,title,category,url,posted_on,pinned,deadline,first_seen,fetched_at,"
    "changed_at,change_kind,previous_title"
)
HEAVY_NOTICE_COLUMNS = ("body", "body_html", "attachments", "images")
UNFETCHED_COLUMNS = ",".join((
    "id", "source_id", "article_no", "title", "category", "url", "posted_on", "pinned", "deadline",
    "first_seen", "fetched_at", "body", "body_html", "attachments", "images", "changed_at",
    "change_kind", "previous_title",
))


def fill_bodies(store, rows: list[dict], previous: dict, skip: set[str] = frozenset()) -> set[str]:
    """저장돼 있던 글을 다시 쓸 때만, 가벼운 조회로 빠진 본문·HTML·첨부·그림을 그 글에 한해 채운다."""
    loader = getattr(store, "notice_bodies", None)
    need = [r["id"] for r in rows if r["id"] in previous and r["id"] not in skip]
    if loader is None or not need:
        return set()
    heavy = loader(need)
    for row in rows:
        if row["id"] in heavy:
            row.update(heavy[row["id"]])
    # 읽는 사이 지워진 글(조회에 없음)은 본문 None으로 다시 쓰지 않도록 알려 준다.
    return {i for i in need if i not in heavy}


def _same_instant(old: object, new: object) -> bool:
    """timestamptz로 저장된 마감과 수집한 마감이 같은 시각인지(표기가 달라도 같다). 모르면 다르다고 본다."""
    if old is None or new is None:
        return old is None and new is None
    try:
        a, b = datetime.fromisoformat(str(old)), datetime.fromisoformat(str(new))
    except ValueError:
        return False
    a = a if a.tzinfo else a.replace(tzinfo=UTC)
    b = b if b.tzinfo else b.replace(tzinfo=UTC)
    return a == b


def _chunks(items: list, size: int):
    for offset in range(0, len(items), size):
        yield items[offset:offset + size]


SQLSTATES = {"22023", "23503", "23505", "25006", "40001", "40P01", "42501", "53300", "55P03",
             "57014", "57P01", "08000", "08003", "08006"}
ERROR_KINDS = {
    StoreError: "StoreError", FetchError: "FetchError", ParseError: "ParseError",
    BoardProbeError: "BoardProbeError", ValueError: "ValueError", TypeError: "TypeError",
    KeyError: "KeyError", OSError: "OSError", yaml.YAMLError: "YAMLError",
}
# 에브리타임 로그인이 풀리면 관리자 화면에 '에브리타임 다시 로그인 필요'로 보인다(FetchError보다 먼저 맞춘다).
ERROR_KINDS = {everytime.EverytimeSessionError: "EverytimeSession", **ERROR_KINDS}


def error_kind(error: Exception) -> str:
    cause = error.__cause__
    if isinstance(error, StoreError) and isinstance(cause, httpx.RequestError):
        return "StoreTimeout" if isinstance(cause, httpx.TimeoutException) else "StoreTransportError"
    return next((kind for cls, kind in ERROR_KINDS.items() if isinstance(error, cls)), "OtherError")


def rpc_missing(error: httpx.HTTPError) -> bool:
    """HTTP 404이거나 PostgREST가 함수를 못 찾았다(PGRST202, 42883)고 답한 경우만 참."""
    if not isinstance(error, httpx.HTTPStatusError):
        return False
    if error.response.status_code == 404:
        return True
    try:
        data = error.response.json()
    except ValueError:
        return False
    return isinstance(data, dict) and data.get("code") in ("PGRST202", "42883")


def store_sqlstate(error: httpx.HTTPError) -> str | None:
    if not isinstance(error, httpx.HTTPStatusError):
        return None
    try:
        data = error.response.json()
    except ValueError:
        return None
    code = data.get("code") if isinstance(data, dict) else None
    return code if isinstance(code, str) and code in SQLSTATES else None


def record_ops(store, rpc: str, payload: dict) -> None:
    try:
        store._request("POST", f"rpc/{rpc}", json=payload, timeout=2)
    except Exception:
        # Optional telemetry must never mask the worker outcome or log response data.
        print(f"운영 기록 실패 ({rpc})", file=sys.stderr, flush=True)


class WorkerRun:
    def __init__(self, worker: str):
        self.worker = worker
        self.started_at = datetime.now(UTC)
        self.started = time.monotonic()
        self.stage = "configuration"
        self.failure: dict = {}
        self.data: dict = {}

    def fail(self, error: Exception | str, partial: bool = False) -> None:
        self.failure = {
            **({"partial": True} if partial else {}),
            "stage": self.stage,
            "kind": error_kind(error) if isinstance(error, Exception) else error,
            "sqlstate": error.sqlstate if isinstance(error, StoreError) else None,
        }

    def record(self, store) -> None:
        invocation = os.environ.get("INVOCATION_ID", "").lower()
        if not re.fullmatch(r"[0-9a-f]{32}", invocation):
            invocation = ""
        record_ops(store, "admin_record_ops_run", {
            "p_worker": self.worker,
            "p_started_at": self.started_at.isoformat(),
            "p_finished_at": datetime.now(UTC).isoformat(),
            "p_run": {
                **self.data, **self.failure,
                **({"invocation_id": invocation} if invocation else {}),
                "duration_ms": int((time.monotonic() - self.started) * 1000),
            },
        })


def board_failed(failures: dict[str, str] | None, source_id: str, error: Exception) -> None:
    if failures is not None:
        failures[source_id] = error_kind(error)


def count_notice_failure(failures: dict[str, int] | None, source_id: str) -> None:
    if failures is not None:
        failures[source_id] = failures.get(source_id, 0) + 1


def detail_failure(notice_id: str, action: str, error: Exception) -> int | None:
    cause = error.__cause__
    if isinstance(error, BoardProbeError):
        status = error.http_status
    elif isinstance(cause, httpx.HTTPStatusError):
        status = cause.response.status_code
    else:
        status = None
    label = f", HTTP {status}" if status is not None else ""
    print(f"{notice_id}: {action} 실패 ({type(error).__name__}{label})", flush=True)
    return status


class NoticeStore:
    restricted = False   # Supabase가 402(요금제 제한)로 답한 뒤에는 True

    @property
    def _source_cache(self) -> dict:
        # 한 실행 안에서 같은 게시판 행을 다시 읽지 않는 캐시(쓰면 비운다). 값이 몇 개뿐이라 dict로 충분하다.
        return self.__dict__.setdefault("_source_rows", {})

    def __init__(self, url: str, key: str):
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or not parsed.hostname.endswith(".supabase.co")
            or parsed.username
            or parsed.password
            or parsed.port
            or parsed.path not in ("", "/")
            or parsed.query
            or parsed.fragment
            or not key.startswith("sb_secret_")
        ):
            raise ValueError("invalid Supabase worker configuration")
        self.client = httpx.Client(
            base_url=f"https://{parsed.hostname}/rest/v1/",
            timeout=30,
            headers={"apikey": key},
        )
        self.ops_ai_limits: dict[tuple[str, str], dict[str, int]] = {}

    def _request(self, method: str, path: str, **kwargs):
        if self.restricted:
            # 402 뒤에는 요청을 보내지 않는다(재시도 폭주 방지). 호출한 쪽은 평소 저장소 오류처럼 처리한다.
            raise SupabaseRestricted("supabase plan restriction (402)")
        try:
            result = self.client.request(method, path, **kwargs)
            result.raise_for_status()
            return result
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 402:
                self.restricted = True
                print("Supabase 요금제 제한(402)", flush=True)
                raise SupabaseRestricted(
                    "supabase plan restriction (402)", store_sqlstate(exc)) from exc
            raise StoreError(
                f"notice store request failed: {type(exc).__name__}", store_sqlstate(exc),
                missing_function=rpc_missing(exc),
            ) from exc
        except httpx.HTTPError as exc:
            raise StoreError(
                f"notice store request failed: {type(exc).__name__}", store_sqlstate(exc),
            ) from exc

    def source(self, source_id: str) -> dict | None:
        if source_id in self._source_cache:
            return self._source_cache[source_id]
        rows = self._request(
            "GET", "platform_sources", params={"id": f"eq.{source_id}", "select": "*"}
        ).json()
        row = rows[0] if rows else None
        self._source_cache[source_id] = row
        return row

    def notices(self, source_id: str, article_numbers: list[str]) -> dict[str, dict]:
        if not article_numbers:
            return {}
        # Limit the response to the current board page, even when the archive grows.
        if not re.fullmatch(r"[a-z0-9-]+", source_id) or any(
            not n.isascii() or not n.isdecimal() for n in article_numbers
        ):
            raise ValueError("invalid notice id")
        ids = ",".join(f'"{source_id}/{n}"' for n in article_numbers)
        # 비교와 고르기에는 본문이 필요 없다. 본문류는 실제로 다시 쓸 글만 notice_bodies로 따로 읽는다.
        rows = self._request(
            "GET", "platform_notices", params={"id": f"in.({ids})", "select": LIGHT_NOTICE_COLUMNS}).json()
        return {row["id"]: row for row in rows}

    def notice_bodies(self, notice_ids: list[str]) -> dict[str, dict]:
        """다시 써야 하는 몇 건의 본문·HTML·첨부·그림(그 밖의 글은 읽지 않는다)."""
        found: dict[str, dict] = {}
        for chunk in _chunks(sorted(set(notice_ids)), 100):
            ids = ",".join(f'"{i}"' for i in chunk)
            rows = self._request("GET", "platform_notices", params={
                "id": f"in.({ids})", "select": "id," + ",".join(HEAVY_NOTICE_COLUMNS)}).json()
            found.update({row["id"]: {k: row.get(k) for k in HEAVY_NOTICE_COLUMNS} for row in rows})
        return found

    def deleted_numbers(self, source_id: str, article_numbers: list[str]) -> set[str]:
        """보관 기간이 지나 지운 글(platform_notice_tombstones)의 번호. 다시 저장되지 않는 글이다."""
        if not article_numbers:
            return set()
        if not re.fullmatch(r"[a-z0-9-]+", source_id) or any(
            not n.isascii() or not n.isdecimal() for n in article_numbers
        ):
            raise ValueError("invalid notice id")
        ids = ",".join(f'"{source_id}/{n}"' for n in article_numbers)
        rows = self._request("GET", "platform_notice_tombstones",
                             params={"id": f"in.({ids})", "select": "id"}).json()
        return {str(row["id"]).split("/", 1)[1] for row in rows}

    def unfetched_external(self, source_id: str, limit: int = 50) -> list[dict]:
        """본문을 아직 못 읽은 이 게시판의 저장된 글(현재 목록에서 빠진 글 포함), 최신 순."""
        if not re.fullmatch(r"[a-z0-9-]+", source_id):
            raise ValueError("invalid source id")
        return self._request("GET", "platform_notices", params={
            "source_id": f"eq.{source_id}", "fetched_at": "is.null", "select": UNFETCHED_COLUMNS,
            "order": "first_seen.desc", "limit": str(limit)}).json()

    def fetched_external_numbers(self, source_id: str, limit: int = 300) -> list[str]:
        """본문을 이미 읽은 이 게시판의 최근 글 번호."""
        if not re.fullmatch(r"[a-z0-9-]+", source_id):
            raise ValueError("invalid source id")
        rows = self._request("GET", "platform_notices", params={
            "source_id": f"eq.{source_id}", "fetched_at": "not.is.null", "select": "article_no",
            "order": "first_seen.desc", "limit": str(limit)}).json()
        return [str(row["article_no"]) for row in rows]

    def recheck_pool(self, source_ids: list[str], now: datetime) -> tuple[list[dict], set[str]]:
        """다시 읽을 후보 글(본문 없는 가벼운 열)과 "중요한 글" 번호(저장했거나 관련 있음·확인 필요 판정).

        본문류는 고른 몇 건만 run_recheck에서 읽는다. 중요한 글은 후보 번호를 DB에 물어 확인한다
        (저장·판정 표 전체를 매번 내려받지 않는다). 함수가 아직 없으면 예전 방식으로 읽는다."""
        now = now.astimezone(UTC)
        cols = ("id,source_id,url,pinned,deadline,first_seen,fetched_at,"
                "source_gone_at,recheck_failed_at,"
                "recheck_404_since,recheck_5xx_since,recheck_5xx_count")
        eligible = {"fetched_at": "not.is.null", "source_gone_at": "is.null", "select": cols}
        sources = ",".join(source_ids)
        rows = self._request("GET", "platform_notices", params={
            **eligible, "source_id": f"in.({sources})",
            "first_seen": f"gte.{(now - RECHECK_RECENT_WINDOW).isoformat()}",
            "limit": "500"}).json()
        pinned = self._request("GET", "platform_notices", params={
            **eligible, "source_id": f"in.({sources})", "pinned": "eq.true", "limit": "200"}).json()
        have = {row["id"] for row in rows}
        rows += [row for row in pinned if row["id"] not in have]
        have = {row["id"] for row in rows}
        important: set[str] = set()
        try:
            for chunk in _chunks(sorted(have), 500):
                important |= set(self._request(
                    "POST", "rpc/recheck_important_ids", json={"p_ids": chunk}).json())
            # 오래된 중요한 글: 가장 오래 안 본 것부터 최대 200건(후보 선택이 어차피 그 순서로 고른다).
            # 이미 가진 글은 SQL에서 빼고 받는다(그래야 한도 200건이 새 글로 채워진다).
            due = self._request("POST", "rpc/recheck_important_due", json={
                "p_source_ids": source_ids, "p_now": now.isoformat(), "p_limit": 200,
                "p_exclude": sorted(have)}).json()
            wanted = [i for i in due if i not in have and i.split("/")[0] in source_ids]
            important |= set(wanted)
            old_left = 200
            for chunk in _chunks(wanted, 200):
                ids = ",".join(f'"{i}"' for i in chunk)
                found = self._request("GET", "platform_notices", params={
                    **eligible, "id": f"in.({ids})", "limit": str(old_left)}).json()
                rows.extend(found)
                old_left -= len(found)
                if not old_left:
                    break
        except (StoreError, ValueError, TypeError) as exc:
            # 함수가 없는 환경만 옛 무거운 조회로 되돌린다. 시간 초과·5xx 같은 일시 오류는 그대로 올린다.
            if not (isinstance(exc, StoreError) and exc.missing_function):
                raise
            rows, important = self._recheck_pool_legacy(source_ids, now, eligible, rows, pinned)
        # 조회 한도를 따로 두어 오래된 제외 글도 복구 확인을 받고 일반 후보에는 영향을 주지 않는다.
        recovery = self._request("GET", "platform_notices", params={
            **eligible, "source_id": f"in.({sources})", "source_gone_at": "not.is.null",
            "recheck_failed_at": f"lte.{(now - RECHECK_GONE_INTERVAL).isoformat()}",
            "or": f"(deadline.is.null,deadline.gte.{now.isoformat()})",
            # 실행당 1건만 쓰지만, 본문 한도를 다 쓴 게시판의 글이 앞을 막지 않게 넉넉히 읽는다.
            "order": "recheck_failed_at.asc,id.asc", "limit": str(RECHECK_RECOVERY_POOL),
        }).json()
        return rows + recovery, important

    def _recheck_pool_legacy(self, source_ids, now, eligible, rows, pinned):
        """DB 함수가 없는 환경용: 저장·판정 표에서 번호를 읽어(최대 5000) 번호순으로 고른다."""
        important = set()
        for table, params in (
            ("user_notice_states", {"is_saved": "eq.true", "select": "notice_id", "limit": "5000"}),
            ("user_notice_judgments",
             {"verdict": "in.(relevant,maybe)", "select": "notice_id", "limit": "5000"}),
        ):
            important |= {row["notice_id"] for row in self._request("GET", table, params=params).json()}
        have = {row["id"] for row in rows}
        wanted = sorted(i for i in important if i not in have and i.split("/")[0] in source_ids)
        old_left = 200
        rows = list(rows)
        for chunk in _chunks(wanted, 200):
            ids = ",".join(f'"{i}"' for i in chunk)
            found = self._request("GET", "platform_notices", params={
                **eligible, "id": f"in.({ids})", "limit": str(old_left)}).json()
            rows.extend(found)
            old_left -= len(found)
            if not old_left:
                break
        return rows, important

    def update_recheck(self, row: dict, values: dict) -> bool:
        """Apply a recheck only while the fetched body and last attempt match our snapshot."""
        previous_failure = row.get("recheck_failed_at")
        gone_at = row.get("source_gone_at")
        return bool(self._request("PATCH", "platform_notices", params={
            "id": f"eq.{row['id']}", "fetched_at": f"eq.{row['fetched_at']}",
            "source_gone_at": f"eq.{gone_at}" if gone_at else "is.null",
            "recheck_failed_at": f"eq.{previous_failure}" if previous_failure else "is.null",
            "select": "id",
        }, json=values, headers={"Prefer": "return=representation"}).json())

    def _paged_rows(self, table: str, params: dict[str, str]) -> Iterator[dict]:
        offset = 0
        while True:
            page = {**params, "offset": str(offset), "limit": "1000"}
            rows = self._request("GET", table, params=page).json()
            if not rows:
                return
            yield from rows
            offset += len(rows)

    def dormant_user_ids(self) -> frozenset[str]:
        # A scalar array keeps the whole snapshot even when PostgREST caps the number of rows.
        try:
            return frozenset(self._request("POST", "rpc/dormant_user_snapshot", json={}).json())
        except (StoreError, ValueError, TypeError) as exc:
            print(f"경고: 휴면 사용자 조회 실패 ({type(exc).__name__})", file=sys.stderr, flush=True)
            return frozenset()

    def subscribed_source_ids(self) -> set[str]:
        """Boards followed by at least one non-dormant user."""
        dormant_users = self.dormant_user_ids()
        try:
            # 구독 표 전체(사용자×게시판)를 내려받지 않고 게시판 번호만 받는다.
            ids = self._request("POST", "rpc/subscribed_source_ids",
                                json={"p_dormant_users": sorted(dormant_users)}).json()
            if isinstance(ids, list):
                return {str(i) for i in ids}
        except StoreError as exc:
            if not exc.missing_function:
                raise   # 시간 초과·5xx·402는 구독 전체를 내려받는 무거운 조회로 바꾸지 않는다
        except ValueError:
            pass  # 함수가 아직 없으면 예전 방식으로 읽는다
        rows = self._paged_rows("user_source_subscriptions", {
            "select": "user_id,source_id", "order": "user_id,source_id",
        })
        return {row["source_id"] for row in rows if row["user_id"] not in dormant_users}

    def shared_sources(self) -> list[dict]:
        rows = self._request("GET", "platform_sources", params={
            "select": "id,name,url", "shared_board": "eq.true", "external": "eq.false", "limit": "1000"
        }).json()
        return [{**row, "kind": "skku-cms", "on_demand": True, "shared": True} for row in rows]

    def process_board_requests(self) -> None:
        requests = self._request("GET", "shared_board_requests", params={
            "select": "id,name,url", "status": "eq.pending", "order": "created_at.asc", "limit": "3"
        }).json()
        for request in requests:
            try:
                if not re.fullmatch(r"[가-힣A-Za-z0-9 ·&()_-]{1,60}", request["name"].strip()):
                    raise BoardProbeError("unsupported name")
                candidate, notices = probe_board(request["url"])
                initial = [{"article_no": n.article_no, "title": n.title, "category": n.category,
                            "url": n.url, "posted_on": n.posted_on.isoformat(), "pinned": n.pinned}
                           for n in notices]
                self._request("POST", "rpc/publish_shared_board", json={
                    "request_id": request["id"], "canonical_url": candidate.url, "initial_notices": initial
                })
            except BoardProbeError:
                self._request("POST", "rpc/request_shared_board_review", json={"request_id": request["id"]})

    def register_sources(self, rows: list[dict]) -> None:
        """Make catalog boards subscribable without touching boards that already have a collection history."""
        if rows:
            self._source_cache.clear()
            self._request(
                "POST",
                "platform_sources",
                params={"on_conflict": "id"},
                json=rows,
                headers={"Prefer": "resolution=ignore-duplicates,return=minimal"},
            )

    def upsert(self, table: str, rows: list[dict]) -> None:
        if table == "platform_sources":
            self._source_cache.clear()
        if rows:
            self._request(
                "POST",
                table,
                params={"on_conflict": "id"},
                json=rows,
                headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            )

    def mark_on_demand(self, sources: list[dict]) -> None:
        """설정이 바뀐 게시판의 늦음 경고 기준을 양방향으로 맞춘다."""
        self._source_cache.clear()
        for on_demand in (True, False):
            source_ids = [s["id"] for s in sources if bool(s.get("on_demand")) == on_demand]
            if source_ids:
                self._request(
                    "PATCH", "platform_sources",
                    params={
                        "id": f"in.({','.join(source_ids)})",
                        "on_demand": "eq.false" if on_demand else "eq.true",
                    },
                    json={"on_demand": on_demand},
                    headers={"Prefer": "return=minimal"}, timeout=2,
                )

    def clear_dormant(self, source_ids: list[str]) -> None:
        """구독자가 없어 수집하지 않는 게시판의 마지막 성공 시각을 비운다.
        화면의 기준 시각은 가장 오래된 성공 시각을 따라서, 수집이 멈춘 게시판이 남아 있으면
        모든 사용자에게 "새 공지를 못 가져왔어요"가 뜬다(비운 값은 계산에서 빠진다).
        나중에 누가 구독하면 다시 수집되고 시각이 채워진다."""
        if source_ids:
            self._source_cache.clear()
            self._request(
                "PATCH", "platform_sources",
                params={"id": f"in.({','.join(source_ids)})", "last_success_at": "not.is.null"},
                json={"last_success_at": None},
                headers={"Prefer": "return=minimal"},
            )

    def purge_expired(self) -> dict:
        """보관 기간이 지난 공지와 딸린 데이터를 지운다(마감 30일 뒤, 마감 없으면 90일 뒤, 저장한 공지 제외).
        배치라 수집 때마다 불러도 가볍다. 지운 번호는 기록해, 다시 수집돼도 새 글로 들어오지 않는다."""
        data = self._request("POST", "rpc/purge_expired_data", json={}).json()
        # 클라이언트 오류 기록(14일 보관)도 같이 지운다. 실패해도 공지 정리 결과는 그대로 돌려준다.
        try:
            self._request("POST", "rpc/purge_client_errors", json={})
        except Exception:
            pass
        return data if isinstance(data, dict) else {}

    # ── 동아리 모집(club_recruit) ──
    def club_state(self, key: str) -> datetime | None:
        rows = self._request("GET", "club_collection_state",
                             params={"key": f"eq.{key}", "select": "last_success_at"}).json()
        return _when(rows[0].get("last_success_at")) if rows else None

    def set_club_state(self, key: str, stamp: str) -> None:
        self._request("POST", "club_collection_state", params={"on_conflict": "key"},
                      json=[{"key": key, "last_success_at": stamp}],
                      headers={"Prefer": "resolution=merge-duplicates,return=minimal"})

    def set_club_failure(self, kind: str, stamp: str) -> None:
        """에브리타임 마지막 실패(관리자 상태용). kind는 session(로그인 풀림) 또는 error."""
        self._request("POST", "club_collection_state", params={"on_conflict": "key"},
                      json=[{"key": "everytime-club-failure", "last_success_at": stamp, "detail": kind}],
                      headers={"Prefer": "resolution=merge-duplicates,return=minimal"})

    def swap_ops_secret(self, name: str, old: str | None, new: str) -> bool:
        """저장된 세션을 바뀐 값으로 교체한다. 읽은 뒤 관리자가 새로 연결했다면 건드리지 않는다.
        행이 없었으면(old=None) 이미 생겼을 때는 덮어쓰지 않고 넣는다."""
        now = datetime.now(UTC).isoformat()
        if old is None:
            self._request("POST", "ops_secrets", params={"on_conflict": "name"},
                          json=[{"name": name, "ciphertext": new, "updated_at": now}],
                          headers={"Prefer": "resolution=ignore-duplicates,return=minimal"})
            return True
        rows = self._request(
            "PATCH", "ops_secrets",
            params={"name": f"eq.{name}", "ciphertext": f"eq.{old}", "select": "name"},
            json={"ciphertext": new, "updated_at": now}, headers={"Prefer": "return=representation"}).json()
        return bool(rows)

    def ops_secret(self, name: str) -> str | None:
        """관리자 화면이 저장한 암호문 한 건(service_role 전용). 수집 시각이 됐을 때만 읽는다."""
        rows = self._request("GET", "ops_secrets",
                             params={"name": f"eq.{name}", "select": "ciphertext", "limit": "1"}).json()
        return rows[0].get("ciphertext") if rows else None

    def club_names(self) -> list[dict]:
        """이름 맞추기용 동아리 목록(id·name·org만, 약 2백 행)."""
        params = {"removed_at": "is.null", "select": "id,name,org,kind,flagged"}
        return self._request("GET", "clubs", params=params).json()

    def club_sync_directory(self, source_url: str, rows: list[dict]) -> int:
        data = self._request("POST", "rpc/club_sync_directory",
                             json={"p_source_url": source_url, "p_rows": rows}).json()
        return data if isinstance(data, int) else 0

    def club_upsert_posts(self, rows: list[dict]) -> int:
        """모집 글 묶음 저장(공지 행 + 동아리 정보). 한 번의 호출로 끝난다."""
        if not rows:
            return 0
        data = self._request("POST", "rpc/club_upsert_posts", json={"p_rows": rows}).json()
        return data if isinstance(data, int) else 0

    def club_seen_posts(self, ids: list[str]) -> set[str]:
        """이미 저장한 에브리타임 글 id(첫 글·재게시). 이번 쪽 id만 한 번에, 열 둘만 받는다."""
        ids = [i for i in ids if i.isdigit()]
        if not ids:
            return set()
        listed = ",".join(ids)
        params = {"origin": "eq.everytime", "select": "origin_post_id,alt_post_ids",
                  "or": f"(origin_post_id.in.({listed}),alt_post_ids.ov.{{{listed}}})"}
        seen: set[str] = set()
        for row in self._request("GET", "notice_club_meta", params=params).json():
            seen.add(row["origin_post_id"])
            seen.update(row.get("alt_post_ids") or [])
        return seen

    def club_school_candidates(self, low: date, high: date) -> list[dict]:
        """학교 공지 후보(동아리 출처 제외, 최근 며칠). 열 다섯 개만, 최대 300행을 실행당 한 번 받는다."""
        params = {"select": "id,title,dup_key,deadline,posted_on", "source_id": "not.like.club-*",
                  "dup_key": "not.is.null", "and": f"(posted_on.gte.{low},posted_on.lte.{high})",
                  "order": "posted_on.desc", "limit": "300"}
        return self._request("GET", "platform_notices", params=params).json()

    def touch_club_sources(self, stamp: str) -> None:
        """동아리 출처 세 개의 마지막 확인 시각(관리자 화면의 '늦음' 경고가 거짓으로 뜨지 않게)."""
        self._source_cache.clear()
        ids = "in.(club-campus,club-federation,club-flagged)"
        self._request("PATCH", "platform_sources", params={"id": ids},
                      json={"last_success_at": stamp}, headers={"Prefer": "return=minimal"})

    def close(self):
        if ai_limits := getattr(self, "ops_ai_limits", None):
            self.ops_ai_limits = {}
            record_ops(self, "admin_record_ops_ai_limits", {
                "p_counts": [{"day": day, "provider": provider, **counts}
                             for (day, provider), counts in ai_limits.items()],
            })
        self.client.close()


# 처음 구독이 몰려도 서버가 오래 묶이지 않게, 한 번의 실행에서 받는 본문 수를 제한한다.
# 못 받은 글은 다음 실행에 이어서 받는다.
DETAIL_BUDGET = 60
# 현장실습지원센터(tollgate.skku.edu)는 robots.txt가 막지만 소유자 지시(2026-12-05)로 공개 목록만 읽는다.
# 외부 인턴과 같은 한도: 목록은 한 시간에 한 번, 본문은 실행당 최대 5건(docs/BLOCKERS.md).
TOLLGATE_DETAILS = 5
PURGE_COUNTS = (
    "notices", "expired", "ocr_cache", "canvas_alerts", "old_tombstones", "team", "qe",
    "saved_deadline_reminders", "ops_run_events", "ops_ai_days",
)


def paused_sources(settings: dict) -> list[str]:
    """설정에서 일시 중지한(paused: true) 게시판.
    수집하지 않고 화면에서도 숨긴다(설정은 남겨 다시 켤 수 있다)."""
    return [s["id"] for s in settings["sources"] if s.get("paused")]


def school_sources(settings: dict) -> list[dict]:
    sources = [s for s in settings["sources"]
               if s.get("kind") in {"skku-cms", "gnuboard", "tollgate", "xpressengine"}
               and not s.get("external")]
    if not sources or len({s["id"] for s in sources}) != len(sources):
        raise ValueError("invalid school sources")
    return sources


def collection_targets(settings: dict, subscribed: set[str]) -> list[dict]:
    """Default boards always; catalog (on_demand) boards only when someone follows them."""
    return [s for s in school_sources(settings) if not s.get("on_demand") or s["id"] in subscribed]


def register_catalog(settings: dict, store: NoticeStore) -> None:
    catalog = [s for s in school_sources(settings) if s.get("on_demand")]
    store.register_sources([{"id": s["id"], "name": s["name"], "url": s["url"]} for s in catalog])


@dataclass
class BoardHealth:
    list_ok: bool | None = None
    details_ok: set[str] = field(default_factory=set)
    details_failed: set[str] = field(default_factory=set)

    def can_count_failure(self, notice_id: str) -> bool:
        if self.list_ok is False:
            return False
        # 목록이 열려도 여러 글의 본문이 모두 실패하면 본문 서버 장애로 볼 수 있다.
        return bool(self.details_ok - {notice_id}) or (
            self.list_ok is True and not (self.details_failed - {notice_id})
        )


def run_collection(
    settings: dict, store: NoticeStore, now: datetime, subscribed: set[str] | None = None,
    *, failures: dict[str, str] | None = None, detail_failures: dict[str, int] | None = None,
    recheck_failures: dict[str, int] | None = None,
) -> tuple[int, int]:
    sources = collection_targets(settings, subscribed or set())
    if not sources:
        return 0, 0
    details_left = DETAIL_BUDGET
    stamp = now.astimezone(KST).isoformat()
    gap = max(1.5, float(settings.get("request_gap_seconds", 1.5)))
    agent, timeout = settings["user_agent"], float(settings["timeout_seconds"])
    last_request = None
    total, failed = 0, 0
    # 실행당 본문 한도가 있는 게시판이 이번 실행에 남긴 본문 수(다시 읽기도 같은 한도를 쓴다).
    body_left = {s["id"]: TOLLGATE_DETAILS for s in sources if s.get("kind") == "tollgate"}
    board_health = {s["id"]: BoardHealth() for s in sources}

    def pace():
        nonlocal last_request
        if last_request is not None:
            time.sleep(max(0, gap - (time.monotonic() - last_request)))
        last_request = time.monotonic()

    for source in sources:
        if getattr(store, "restricted", False):
            break   # 402 뒤에는 학교 사이트도 더 읽지 않고 멈춘다
        health = board_health[source["id"]]
        try:
            source_details = body_left.get(source["id"])
            if source_details is not None:
                last = _when((store.source(source["id"]) or {}).get("last_success_at"))
                if last is not None and timedelta(0) <= now - last < EXTERNAL_INTERVAL:
                    continue
            pace()
            if source.get("shared"):
                html = fetch_shared_page(source["url"], source["url"])
            elif source.get("kind") in {"gnuboard", "tollgate", "xpressengine"}:
                html = fetch_list(source["url"], agent, timeout, strict=True)
            else:
                html = fetch_list(source["url"], agent, timeout)
            notices = parse_list(html, source["id"], source["url"])
            # A pinned notice can also appear in the regular list. Keep it only once.
            notices = list({n.article_no: n for n in reversed(notices)}.values())
            previous = store.notices(source["id"], [n.article_no for n in notices])
            previous_source = store.source(source["id"]) or {}
            source_row = {
                "id": source["id"],
                "name": source["name"],
                "url": source["url"],
                "last_success_at": previous_source.get("last_success_at"),
            }
            if source.get("shared"):
                source_row["shared_board"] = True
            store.upsert("platform_sources", [source_row])
            updates = []
            detailed: set[str] = set()
            if source_details is not None:
                # 본문 한도가 있는 게시판은 아직 저장하지 않은 글을 먼저, 그 안에서 최신 글부터 본문을 받는다.
                # 본문이 계속 실패하는 저장된 글이 한도를 다 쓰지 않게 하고, 같은 날짜는 목록 순서를 지킨다.
                stored = {key.split("/", 1)[1] for key in previous}
                # 보관 기간이 지나 지운 글은 저장해도 DB가 버리므로 본문 한도를 쓰지 않게 뺀다.
                try:
                    gone = store.deleted_numbers(
                        source["id"], [n.article_no for n in notices if n.article_no not in stored])
                except StoreError:
                    gone = set()  # 조회만 실패하면 그대로 수집한다(지운 글은 DB 트리거가 다시 넣지 않는다).
                notices = [n for n in notices if n.article_no not in gone]
                notices = sorted(
                    reversed(notices), reverse=True,
                    key=lambda n, stored=stored: (n.article_no not in stored, n.posted_on, n.pinned))
            for notice in notices:
                notice_id = f"{source['id']}/{notice.article_no}"
                old = previous.get(notice_id, {})
                # 학교 목록은 고친 글의 날짜를 오늘로 바꿔 보여 준다. 원본(alert)처럼 처음 본 게시일을 지켜
                # 고친 글이 새 글처럼 "오늘"에 올라오지 않게 한다. 수정은 changed_at과 "수정됨"으로 알린다.
                posted_on = _first_posted_on(old, notice.posted_on)
                deadline = extract_deadline(notice.title, posted_on)
                metadata = {
                    "id": notice_id,
                    "source_id": source["id"],
                    "article_no": notice.article_no,
                    "title": notice.title,
                    "category": notice.category,
                    "url": notice.url,
                    "posted_on": posted_on.isoformat(),
                    "pinned": notice.pinned,
                    "deadline": deadline.isoformat() if deadline else None,
                }
                changed = not old or any(
                    old.get(key) != value for key, value in metadata.items() if key != "deadline"
                )
                title_changed = bool(old) and old.get("title") != notice.title
                needs_detail = not old.get("fetched_at") or title_changed
                if not changed and not needs_detail:
                    continue
                row = {
                    **metadata,
                    "first_seen": old.get("first_seen", stamp),
                    "fetched_at": old.get("fetched_at"),
                    "body": old.get("body"),
                    "body_html": old.get("body_html"),
                    "attachments": old.get("attachments", []),
                    "images": old.get("images", []),
                    "changed_at": stamp if title_changed else old.get("changed_at"),
                    "change_kind": "제목" if title_changed else old.get("change_kind"),
                    "previous_title": old.get("title") if title_changed else old.get("previous_title"),
                }
                if needs_detail and (details_left <= 0 or source_details == 0):
                    if source_details is not None and not old:
                        # 한도가 있는 게시판의 새 글은 본문을 받은 실행에서 저장한다.
                        # 먼저 저장하면 본문 없이 보이고 20분 뒤 제목만으로 AI 판정이 끝난다
                        # (2026-12-05 첫 구독에서 실제로 생김).
                        continue
                    # 이번 실행의 본문 한도를 넘었다. 본문 없이 저장하고 다음 실행에서 이어 받는다.
                    if title_changed:
                        row["fetched_at"] = None
                    needs_detail = False
                if needs_detail:
                    details_left -= 1
                    if source_details is not None:
                        source_details -= 1
                    try:
                        pace()
                        html = (fetch_shared_page(source["url"], notice.url) if source.get("shared")
                                else fetch_detail(notice.url, agent, timeout))
                        detail = parse_detail(html, notice.url)
                        health.details_ok.add(notice_id)
                        new_attachments = [
                            {"name": n, "url": u, "type": t, "size": s} for n, u, t, s in detail.attachments
                        ]
                        if (
                            old.get("fetched_at")
                            and not title_changed
                            and (
                                old.get("body") != detail.body_text
                                or old.get("body_html") != detail.body_html
                                or old.get("attachments", []) != new_attachments
                                or old.get("images", []) != list(detail.images)
                            )
                        ):
                            row.update({"changed_at": stamp, "change_kind": "본문", "previous_title": None})
                        row.update(
                            {
                                "body": detail.body_text,
                                "body_html": detail.body_html,
                                "attachments": new_attachments,
                                "images": list(detail.images),
                                "fetched_at": stamp,
                            }
                        )
                        detailed.add(notice_id)
                    except (FetchError, ParseError, ValueError) as exc:
                        health.details_failed.add(notice_id)
                        count_notice_failure(detail_failures, source["id"])
                        detail_failure(notice_id, "본문", exc)
                        if source_details is not None and not old:
                            continue  # 한도가 있는 게시판의 새 글은 본문을 받을 때까지 저장하지 않는다.
                        # Retry a changed notice on the next run without discarding its old body.
                        row["fetched_at"] = None
                updates.append(row)
            if source_details is not None:
                body_left[source["id"]] = source_details
            missing = fill_bodies(store, updates, previous, detailed)
            # 읽는 사이 지워진 글은 본문 없이 다시 만들지 않는다(새 본문을 받은 글은 그대로 쓴다).
            updates = [r for r in updates if r["id"] not in missing or r["id"] in detailed]
            store.upsert("platform_notices", updates)
            store.upsert("platform_sources", [{**source_row, "last_success_at": stamp}])
            health.list_ok = True
            total += len(notices)
            print(f"{source['id']}: 목록 {len(notices)}건, 변경 {len(updates)}건", flush=True)
        except (FetchError, ParseError, StoreError, KeyError, TypeError, ValueError) as exc:
            health.list_ok = False
            failed += 1
            board_failed(failures, source["id"], exc)
            print(f"{source['id']}: 수집 실패 ({type(exc).__name__})", flush=True)
    try:
        rechecked = run_recheck(
            sources, store, settings, now, body_left, board_health=board_health, failures=recheck_failures,
        )
        if rechecked:
            print(f"본문 다시 읽기 {rechecked}건", flush=True)
    except (StoreError, KeyError, TypeError, ValueError) as exc:
        print(f"본문 다시 읽기 실패 ({type(exc).__name__})", flush=True)
    mirror_collected_media(store, sources)
    return total, failed


# 원본(alert)과 같은 재확인: 실행당 최대 3건, 중요한 글(저장했거나 관련 있음·확인 필요)은 12시간마다 먼저,
# 올라온 지 48시간 안의 새 글은 3시간마다(최신 글 먼저). 마감이 지난 글은 읽지 않는다.
RECHECK_PER_RUN = 3
RECHECK_IMPORTANT_INTERVAL = timedelta(hours=12)
RECHECK_RECENT_INTERVAL = timedelta(hours=3)
RECHECK_RECENT_WINDOW = timedelta(hours=48)
RECHECK_PINNED_INTERVAL = timedelta(hours=24)   # 오래된 고정 공지도 하루에 한 번은 본문이 바뀌었는지 본다
RECHECK_404_WINDOW = timedelta(hours=6)
RECHECK_5XX_LIMIT = 3
RECHECK_5XX_WINDOW = timedelta(hours=24)
RECHECK_GONE_INTERVAL = timedelta(days=7)
# 복구 확인이 이만큼 더 밀리면(마지막 확인 뒤 10일) 다른 후보보다 먼저 한 자리를 받는다(영영 밀리지 않게).
RECHECK_GONE_OVERDUE = timedelta(days=3)
RECHECK_RECOVERY_POOL = 20
EXTERNAL_INTERVAL = timedelta(minutes=55)


def _when(value: object) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else None


def recheck_candidates(rows: list[dict], important: set[str], now: datetime,
                       body_left: dict[str, int] | None = None) -> list[dict]:
    """다시 읽을 글을 정한다(원본 _recheck_candidates와 같은 순서): 중요한 글, 그다음 갓 올라온 글(최신순)."""
    urgent: list[tuple[datetime, str, dict]] = []
    fresh: list[tuple[datetime, str, dict]] = []
    stale: list[tuple[datetime, str, dict]] = []
    recovery: list[tuple[datetime, str, dict]] = []
    for row in rows:
        fetched, seen = _when(row.get("fetched_at")), _when(row.get("first_seen"))
        deadline = _when(row.get("deadline"))
        try:
            value = str(row.get("url") or "")
            url = urlsplit(value)
            school = (url.hostname or "").endswith(".skku.edu")
        except ValueError:
            continue
        eligible_url = school or aibootcamp.article_no(url) or startup.article_no(value)
        if fetched is None or not eligible_url or (deadline and deadline < now):
            continue
        last_attempt = max(fetched, _when(row.get("recheck_failed_at")) or fetched)
        if gone_at := _when(row.get("source_gone_at")):
            last_attempt = max(last_attempt, gone_at)
            if now - last_attempt >= RECHECK_GONE_INTERVAL:
                recovery.append((last_attempt, row["id"], row))
            continue
        age = now - last_attempt
        is_recent = seen is not None and now - seen < RECHECK_RECENT_WINDOW
        if row["id"] in important and age >= RECHECK_IMPORTANT_INTERVAL:
            urgent.append((last_attempt, row["id"], row))
        elif is_recent and age >= RECHECK_RECENT_INTERVAL:
            fresh.append((seen, row["id"], row))
        elif row.get("pinned") and age >= RECHECK_PINNED_INTERVAL:
            stale.append((last_attempt, row["id"], row))
    urgent.sort(key=lambda item: (item[0], item[1]))
    fresh.sort(key=lambda item: item[1])
    fresh.sort(key=lambda item: item[0], reverse=True)
    # 고정 공지는 가장 오래 안 본 것부터, 위 두 종류가 자리를 다 쓰지 않았을 때만 본다.
    stale.sort(key=lambda item: (item[0], item[1]))
    recovery.sort(key=lambda item: (item[0], item[1]))
    # 실행당 본문 한도가 있는 게시판(body_left)은 남은 수만큼만 고르고, 빈자리는 다음 후보로 채운다.
    left = dict(body_left or {})
    chosen = []
    # 복구 확인은 실행당 최대 1건: 평소엔 중요한 글·새 글·고정 공지가 자리를 다 쓰고 남을 때만,
    # 마지막 확인 뒤 10일이 넘게 밀린 글은 맨 앞에서 한 자리를 받는다.
    overdue = [item for item in recovery if now - item[0] >= RECHECK_GONE_INTERVAL + RECHECK_GONE_OVERDUE][:1]
    order = overdue + urgent + fresh + stale + [item for item in recovery if item not in overdue]
    recovery_taken = 0
    for _, _, row in order:
        is_recovery = bool(row.get("source_gone_at"))
        if is_recovery and recovery_taken:
            continue
        source_id = row.get("source_id")
        if source_id in left:
            if left[source_id] <= 0:
                continue
            left[source_id] -= 1
        chosen.append(row)
        recovery_taken += is_recovery
        if len(chosen) == RECHECK_PER_RUN:
            break
    return chosen


def record_recheck_failure(
    store: NoticeStore, row: dict, now: datetime, status: int | None, *, qualified: bool,
) -> None:
    stamp = now.isoformat()
    values = {"recheck_failed_at": stamp}
    # 게시판 장애와 복구 확인 실패는 다음 요청 간격에만 반영한다.
    if not qualified or row.get("source_gone_at"):
        store.update_recheck(row, values)
        return
    values.update(recheck_404_since=None, recheck_5xx_since=None, recheck_5xx_count=0)
    if status == 404:
        since = _when(row.get("recheck_404_since")) or now
        values["recheck_404_since"] = since.isoformat()
        if now - since >= RECHECK_404_WINDOW:
            values["source_gone_at"] = stamp
    elif status is not None and 500 <= status < 600:
        since = _when(row.get("recheck_5xx_since")) or now
        count = min((row.get("recheck_5xx_count") or 0) + 1, RECHECK_5XX_LIMIT)
        values.update(recheck_5xx_since=since.isoformat(), recheck_5xx_count=count)
        if count >= RECHECK_5XX_LIMIT and now - since >= RECHECK_5XX_WINDOW:
            values["source_gone_at"] = stamp
    store.update_recheck(row, values)


def run_recheck(sources: list[dict], store: NoticeStore, settings: dict, now: datetime,
                body_left: dict[str, int] | None = None, *,
                board_health: dict[str, BoardHealth] | None = None,
                failures: dict[str, int] | None = None) -> int:
    """고쳐졌을 수 있는 글의 본문을 다시 읽고, 바뀌었으면 "수정됨"으로 기록한다.

    body_left: 실행당 본문 한도가 있는 게시판(현장실습지원센터)의 남은 수. 0이면 그 게시판 글은 건너뛴다."""
    body_left = {} if body_left is None else body_left
    # 한도를 다 쓴 게시판은 조회에서부터 빼 다른 게시판의 후보 자리를 차지하지 않게 한다.
    school = [s["id"] for s in sources if not s.get("external") and body_left.get(s["id"], 1) > 0]
    if not school:
        return 0
    stamp = now.astimezone(KST).isoformat()
    rows, important = store.recheck_pool(school, now)
    agent, timeout = settings["user_agent"], float(settings["timeout_seconds"])
    gap = max(1.5, float(settings.get("request_gap_seconds", 1.5)))
    failed_rows: list[tuple[dict, int | None]] = []
    updates: list[tuple[dict, dict]] = []
    source_by_id = {source["id"]: source for source in sources}
    if board_health is None:
        board_health = {source_id: BoardHealth() for source_id in school}
    chosen = recheck_candidates(rows, important, now, body_left)
    loader = getattr(store, "notice_bodies", None)
    if loader is not None and chosen:
        # 후보 조회는 본문 없이 가볍게 했다. 실제로 다시 읽을 몇 건만 본문을 받아 바뀌었는지 비교한다.
        heavy = loader([row["id"] for row in chosen])
        for row in chosen:
            row.update(heavy.get(row["id"], {}))
    for row in chosen:
        health = board_health[row["source_id"]]
        is_recovery = bool(row.get("source_gone_at"))
        if row.get("source_id") in body_left:
            body_left[row["source_id"]] -= 1
        time.sleep(gap)
        try:
            source = source_by_id[row["source_id"]]
            html = (fetch_shared_page(source["url"], row["url"]) if source.get("shared")
                    else fetch_detail(row["url"], agent, timeout))
            detail = parse_detail(html, row["url"])
        except (FetchError, ParseError, ValueError) as exc:
            # 복구 확인 결과는 게시판 상태 판정 증거로 쓰지 않는다.
            if not is_recovery:
                health.details_failed.add(row["id"])
                count_notice_failure(failures, row["source_id"])
            status = detail_failure(row["id"], "본문 다시 읽기", exc)
            failed_rows.append((row, status))
            continue
        if not is_recovery:
            health.details_ok.add(row["id"])
        attachments = [{"name": n, "url": u, "type": t, "size": s} for n, u, t, s in detail.attachments]
        changed = (
            row.get("body") != detail.body_text or row.get("body_html") != detail.body_html
            or row.get("attachments", []) != attachments or row.get("images", []) != list(detail.images)
        )
        update = {"body": detail.body_text, "body_html": detail.body_html, "attachments": attachments,
                  "images": list(detail.images), "fetched_at": stamp}
        # 원문이 사라졌다고 본 글(제외됨, 404·5xx 연속)의 첫 성공은 점검 안내 등으로 본문이 달라 보일 수 있어
        # 본문만 갱신하고 "수정됨"으로 알리지 않는다(다음 정기 다시 읽기부터 정상 감지).
        # 타임아웃 같은 일시 실패 한 번(recheck_failed_at만 있음)은 넣지 않는다: 진짜 수정이 묻히면 안 된다.
        had_failure = bool(
            row.get("source_gone_at") or row.get("recheck_404_since") or row.get("recheck_5xx_since"))
        if changed and not had_failure:
            update.update({"changed_at": stamp, "change_kind": "본문", "previous_title": None})
        updates.append((row, update))

    # 먼저 실패한 글도 같은 실행에서 나중에 받은 다른 글의 결과까지 보고 판정한다.
    for row, status in failed_rows:
        health = board_health[row["source_id"]]
        try:
            record_recheck_failure(store, row, now, status, qualified=health.can_count_failure(row["id"]))
        except StoreError as store_error:
            detail_failure(row["id"], "본문 다시 읽기 실패 기록", store_error)

    done = 0
    for row, update in updates:
        try:
            done += store.update_recheck(row, update)
        except StoreError:
            count_notice_failure(failures, row["source_id"])
            raise
    return done


def run_external_collection(
    settings: dict, store: NoticeStore, now: datetime, post=None, jasoseol: str = "include",
    *, failures: dict[str, str] | None = None, detail_failures: dict[str, int] | None = None,
) -> tuple[int, int]:
    """Collect approved external internship boards like the original service.

    One list request per site per run (at most once an hour), then up to five missing bodies per board.
    The school career center (skku-career-intern) is read like the original service: a plain public list page,
    no login and no bypass of access limits. Its robots.txt disallows crawling, so it is collected
    only because
    the project owner explicitly instructed it (2026-11-08), with the same hourly limit as the others.

    jasoseol: "include"(기본) / "skip"(학교 수집 서비스: Actions 중계가 켜진 자소설만 뺀다) /
    "only"(자소설 중계 서비스: 중계가 켜진 자소설만 다룬다). 중계가 꺼져 있으면(sources.yaml의
    relay.enabled: false) 자소설도 링커리어처럼 학교 수집 서비스가 직접 받되, Cloudflare가 httpx를
    막으므로 표준 urllib 요청(fetch_*_stdlib)으로 보낸다.
    """
    def uses_relay(s: dict) -> bool:
        return s.get("kind") == "jasoseol" and jasoseol_relay.relay_enabled(s)


    sources = [
        s for s in settings["sources"]
        if s.get("external") and not s.get("paused")
        and (jasoseol == "include" or uses_relay(s) == (jasoseol == "only"))
        and (s.get("kind") in COLLECTORS or s.get("kind") == "skku-career-intern")
    ]
    stamp = now.astimezone(KST).isoformat()
    gap = max(1.5, float(settings.get("request_gap_seconds", 1.5)))
    agent, timeout = settings["user_agent"], float(settings["timeout_seconds"])
    injected_post = post
    post = post or (lambda url, body, headers: fetch_json_post(url, body, agent, timeout, headers))
    stdlib_post = injected_post or (
        lambda url, body, headers: fetch_json_post_stdlib(url, body, agent, timeout, headers))
    last_request = None
    total, failed = 0, 0
    if jasoseol == "only" and not any(uses_relay(s) for s in settings["sources"]
                                      if s.get("external") and not s.get("paused")):
        print("자소설 중계가 꺼져 있어 건너뛰어요", flush=True)

    def pace():
        nonlocal last_request
        if last_request is not None:
            time.sleep(max(0, gap - (time.monotonic() - last_request)))
        last_request = time.monotonic()

    for source in sources:
        if getattr(store, "restricted", False):
            break
        source_id = source["id"]
        try:
            previous_source = store.source(source_id) or {}
            try:
                age = now - datetime.fromisoformat(previous_source.get("last_success_at") or "")
                if age.total_seconds() >= 0 and age < EXTERNAL_INTERVAL:
                    continue
            except (TypeError, ValueError):
                pass
            source_post, source_detail = post, fetch_detail
            if source["kind"] == "jasoseol" and not uses_relay(source):
                source_post, source_detail = stdlib_post, fetch_detail_stdlib
            elif source["kind"] == "jasoseol":
                # 서버 IP는 Cloudflare가 막는다. GitHub Actions를 거쳐 목록과 본문을 한 번에 받는다.
                relayed = _relay_jasoseol(source, store, previous_source, now)
                if relayed is None:
                    continue
                source_post, source_detail = relayed.post, relayed.detail
            pace()
            if source["kind"] == "skku-career-intern":
                postings = skku_career_list(fetch_list(source["url"], agent, timeout), now, source_id)
            else:
                postings = COLLECTORS[source["kind"]](source_post, now, source_id)
            numbers = [notice.article_no for notice, _ in postings]
            previous = store.notices(source_id, numbers)
            source_row = {
                "id": source_id,
                "name": source["name"],
                "url": source["url"],
                "external": True,
                "last_success_at": previous_source.get("last_success_at"),
            }
            store.upsert("platform_sources", [source_row])
            rows = []
            unchanged: set[str] = set()   # 저장된 글과 목록 정보가 모두 같아 다시 쓸 필요가 없는 글
            for notice, deadline in postings:
                notice_id = f"{source_id}/{notice.article_no}"
                old = previous.get(notice_id, {})
                title_changed = bool(old) and old.get("title") != notice.title
                posted = _first_posted_on(old, notice.posted_on).isoformat()
                if old and not title_changed and _same_instant(old.get("deadline"), deadline) and all(
                    old.get(key) == value for key, value in (
                        ("source_id", source_id), ("article_no", notice.article_no),
                        ("category", notice.category), ("url", notice.url),
                        ("posted_on", posted), ("pinned", False))):
                    unchanged.add(notice_id)
                rows.append(
                    {
                        "id": notice_id,
                        "source_id": source_id,
                        "article_no": notice.article_no,
                        "title": notice.title,
                        "category": notice.category,
                        "url": notice.url,
                        # 학교 글처럼 처음 본 날짜를 지킨다(원본은 목록이 바뀌어도 날짜를 다시 쓰지 않는다).
                        "posted_on": _first_posted_on(old, notice.posted_on).isoformat(),
                        "pinned": False,
                        "deadline": deadline,
                        "first_seen": old.get("first_seen", stamp),
                        "fetched_at": old.get("fetched_at"),
                        "body": old.get("body"),
                        "body_html": old.get("body_html"),
                        "attachments": old.get("attachments", []),
                        "images": old.get("images", []),
                        "changed_at": stamp if title_changed else old.get("changed_at"),
                        "change_kind": "제목" if title_changed else old.get("change_kind"),
                        "previous_title": (
                            old.get("title") if title_changed else old.get("previous_title")
                        ),
                    }
                )
            # Newest postings without a body first; a failed body stays empty and is retried next run.
            by_number = {r["article_no"]: r for r in rows}
            picked = pick_detail_numbers(
                [(r["article_no"], r["posted_on"]) for r in rows],
                {r["article_no"] for r in rows if r["fetched_at"]}, [], now)
            waiting = [by_number[number] for number in picked]
            # 목록에서 빠진 뒤에도 본문이 빈 저장 글은 남는 몫으로 다시 읽는다(판정 대기열은 본문이 필요).
            listed_ids = {r["id"] for r in rows}
            stale = _stale_unfetched(store.unfetched_external(source_id), listed_ids, now)
            stale = stale[: EXTERNAL_DETAILS_PER_RUN - len(waiting)]
            rows.extend(stale)
            waiting = waiting + stale
            relayed_ok = 0
            # 다시 쓰는 글(바뀌었거나 본문을 받는 글)만 저장된 본문류를 그 글에 한해 읽어 채운다.
            waiting_ids = {r["id"] for r in waiting}
            written = [r for r in rows if r["id"] not in unchanged or r["id"] in waiting_ids]
            missing = fill_bodies(store, written, previous, {r["id"] for r in stale})
            for row in waiting:
                try:
                    pace()
                    if source["kind"] == "linkareer":
                        query = {"query": LK_DETAIL, "variables": {"id": row["article_no"]}}
                        data = post(LK_API, query, LK_HEADERS)
                        detail = parse_linkareer_detail(data, row["article_no"], row["url"])
                    else:
                        html = source_detail(row["url"], agent, timeout)
                        detail = parse_job_detail(html, source["kind"], row["article_no"], row["url"])
                    relayed_ok += 1
                    row.update(
                        {
                            "body": detail.body_text,
                            "body_html": detail.body_html,
                            "attachments": [
                                {"name": n, "url": u, "type": t, "size": z}
                                for n, u, t, z in detail.attachments
                            ],
                            "images": list(detail.images),
                            "fetched_at": stamp,
                        }
                    )
                except (FetchError, ParseError, ValueError) as exc:
                    count_notice_failure(detail_failures, source_id)
                    detail_failure(row["id"], "본문", exc)
            if source["kind"] == "jasoseol" and uses_relay(source) and waiting and not relayed_ok:
                print(f"{source_id}: 본문 중계 {len(waiting)}건 모두 실패", flush=True)
            written = [r for r in written if r["id"] not in missing or r.get("fetched_at") == stamp]
            store.upsert("platform_notices", written)
            store.upsert("platform_sources", [{**source_row, "last_success_at": stamp}])
            total += len(rows)
            print(f"{source_id}: 외부 목록 {len(rows)}건, 본문 {len(waiting)}건 시도", flush=True)
        except (FetchError, ParseError, StoreError, KeyError, TypeError, ValueError) as exc:
            failed += 1
            board_failed(failures, source_id, exc)
            # 자소설 중계 오류 문구는 토큰·응답 본문을 넣지 않게 만들어 두었으므로 원인을 같이 남긴다.
            reason = f": {exc}" if source.get("kind") == "jasoseol" and isinstance(exc, FetchError) else ""
            print(f"{source_id}: 외부 수집 실패 ({type(exc).__name__}{reason})", flush=True)
    return total, failed


def _relay_jasoseol(source: dict, store: NoticeStore, previous_source: dict, now: datetime):
    """Actions 중계 결과. 토큰이 없으면 None(건너뜀), 실패는 FetchError로 올린다."""
    try:
        cfg = jasoseol_relay.load_config(source)
    except ValueError as exc:
        raise FetchError("중계 설정 오류") from exc
    if cfg is None:
        print(f"{source['id']}: 중계 토큰이 없어 건너뛰어요", flush=True)
        return None
    source_id = source["id"]
    stored = store.unfetched_external(source_id)
    have_rows = store.fetched_external_numbers(source_id, jasoseol_relay.MAX_HAVE_IDS)
    have = [n for n in have_rows if jasoseol_relay.ID_RE.fullmatch(str(n))]
    extra = [r["article_no"] for r in _stale_unfetched(stored, set(), now)
             if jasoseol_relay.ID_RE.fullmatch(str(r["article_no"]))][:EXTERNAL_DETAILS_PER_RUN]
    try:
        return jasoseol_relay.run_relay(cfg, have, extra)
    except jasoseol_relay.RelayError as exc:
        raise FetchError(str(exc)) from None
    except Exception as exc:  # 예상 밖 예외도 그 소스만 실패로 센다(토큰·응답은 남기지 않음).
        raise FetchError(f"중계 실패 ({type(exc).__name__})") from None


def _first_posted_on(old: dict, listed: date) -> date:
    """이미 저장한 글이면 저장된 게시일, 처음 보는 글이면 목록의 날짜."""
    try:
        return date.fromisoformat(str(old["posted_on"])[:10])
    except (KeyError, TypeError, ValueError):
        return listed


def _stale_unfetched(stored: list[dict], listed_ids: set[str], now: datetime) -> list[dict]:
    keep = ("id", "source_id", "article_no", "title", "category", "url", "posted_on", "pinned", "deadline",
            "first_seen", "fetched_at", "body", "body_html", "attachments", "images", "changed_at",
            "change_kind", "previous_title")
    today = now.astimezone(KST).date().isoformat()
    out = []
    for old in stored:
        if old.get("id") in listed_ids or old.get("fetched_at"):
            continue
        deadline = old.get("deadline")
        if deadline and str(deadline)[:10] < today:
            continue
        seen = _when(old.get("first_seen"))
        fresh = seen is not None and now - seen <= timedelta(days=14)
        if not (fresh or _recent(str(old.get("posted_on") or ""), now)):
            continue
        out.append({k: old.get(k) for k in keep})
    return sorted(out, key=lambda r: (str(r["posted_on"]), str(r["first_seen"])), reverse=True)


def _recent(posted_on: str, now: datetime) -> bool:
    try:
        return now.date() - datetime.fromisoformat(posted_on).date() <= EXTERNAL_DETAIL_WINDOW
    except ValueError:
        return False


CLUB_DIRECTORY_INTERVAL = timedelta(days=1)
CLUB_EVERYTIME_INTERVAL = timedelta(hours=1)
CLUB_EVERYTIME_BACKOFF = timedelta(hours=6)   # 로그인이 풀리면 6시간 동안 다시 요청하지 않는다


def resolve_everytime_client(store) -> "everytime.Client | None":
    """저장된 세션(ops_secrets)을 먼저 쓰고, 없거나 못 읽으면 환경변수 쿠키로 대신한다."""
    key = os.environ.get(everytime.SESSION_KEY_ENV, "").strip()
    if key and not getattr(store, "restricted", False):
        try:
            stored = store.ops_secret(everytime.SECRET_NAME)
        except StoreError:
            stored = None
        if stored:
            try:
                client = everytime.client_from_secret(everytime.decrypt_session(key, stored))
            except ByokCryptoError:
                print("에브리타임 저장된 세션을 읽지 못해 환경변수 쿠키로 대신해요", flush=True)
            else:
                if client is not None:
                    client.stored_ciphertext = stored
                    return client
    return everytime.client_from_env()


def persist_everytime_rotation(store, client) -> None:
    """서버가 etsid를 바꿨거나 만료를 늦췄으면 암호화해 되저장한다(바뀐 때만 요청 1번)."""
    key = os.environ.get(everytime.SESSION_KEY_ENV, "").strip()
    payload = getattr(client, "rotated_payload", lambda: None)()
    if not key or not payload or getattr(store, "restricted", False):
        return
    try:
        sealed = everytime.encrypt_session(key, payload)
        store.swap_ops_secret(everytime.SECRET_NAME, client.stored_ciphertext, sealed)
        print("에브리타임 세션 갱신 저장", flush=True)
    except (StoreError, ByokCryptoError, ValueError):
        print("에브리타임 세션 갱신 저장 실패", flush=True)


def run_club_collection(
    settings: dict, store: NoticeStore, now: datetime,
    *, fetch=None, failures: dict[str, str] | None = None, everytime_client=None,
) -> int:
    """동아리·학회 모집 모으기. 실패는 이 단계 안에서 세고 학교 공지 수집 결과에는 영향을 주지 않는다.

    1) 동아리 목록 쪽: 하루에 한 번(쪽마다 기록), 쪽당 요청 1회.
    2) 에브리타임 동아리·학회·홍보 게시판: 한 시간에 한 번, 게시판당 요청 1회.
       모집 글은 에브리타임에서만 모으고 묶어서 한 번 upsert한다.
    반환값은 실패한 쪽·출처 수다.
    """
    config = settings.get("clubs") or {}
    if not config:
        return 0
    stamp = now.astimezone(KST).isoformat()
    gap = max(1.5, float(settings.get("request_gap_seconds", 1.5)))
    agent, timeout = settings["user_agent"], float(settings["timeout_seconds"])
    fetch = fetch or (lambda url: fetch_list(url, agent, timeout))
    failed, last_request = 0, None

    def pace():
        nonlocal last_request
        if last_request is not None:
            time.sleep(max(0, gap - (time.monotonic() - last_request)))
        last_request = time.monotonic()

    def due(key: str, interval: timedelta) -> bool:
        last = store.club_state(key)
        return last is None or not (timedelta(0) <= now - last < interval)

    for page in config.get("directory") or []:
        if getattr(store, "restricted", False):
            return failed
        key = f"directory:{page['id']}"
        try:
            if not due(key, CLUB_DIRECTORY_INTERVAL):
                continue
            pace()
            parsed = club_directory.parse_directory(fetch(page["url"]), page)
            changed = store.club_sync_directory(page["url"], [c.row() for c in parsed])
            store.set_club_state(key, stamp)
            print(f"{page['id']}: 동아리 {len(parsed)}곳, 바뀐 것 {changed}곳", flush=True)
        except (FetchError, ParseError, StoreError, KeyError, TypeError, ValueError) as exc:
            if isinstance(exc, StoreError) and exc.missing_function:
                print("동아리 모으기를 건너뛰어요(데이터베이스 준비 전)", flush=True)
                return failed
            failed += 1
            board_failed(failures, key, exc)
            print(f"{page['id']}: 동아리 목록 실패 ({type(exc).__name__})", flush=True)

    rows: list[dict] = []
    names: list[dict] | None = None
    try:
        names = store.club_names()
    except (StoreError, ValueError, TypeError):
        names = None
    et_config = config.get("everytime") or {}
    everytime_stamped = False
    if et_config.get("boards") and not getattr(store, "restricted", False):
        try:
            if due("everytime-club", CLUB_EVERYTIME_INTERVAL) and due(
                    "everytime-club-backoff", CLUB_EVERYTIME_BACKOFF):
                et_client = everytime_client or resolve_everytime_client(store)
                if et_client is None:
                    print("에브리타임 쿠키가 없어 건너뛰어요", flush=True)
                else:
                    rows.extend(everytime.collect(et_client, store, now, et_config["boards"], names or []))
                    everytime_stamped = True
                    persist_everytime_rotation(store, et_client)
        except everytime.EverytimeSessionError as exc:
            failed += 1
            board_failed(failures, "everytime-club", exc)
            print("에브리타임 다시 로그인 필요(6시간 쉬어요)", flush=True)
            try:
                store.set_club_state("everytime-club-backoff", stamp)
                store.set_club_failure("session", stamp)
            except (StoreError, ValueError, TypeError):
                pass
        except (FetchError, StoreError, KeyError, TypeError, ValueError) as exc:
            failed += 1
            board_failed(failures, "everytime-club", exc)
            print(f"에브리타임 실패 ({type(exc).__name__})", flush=True)
            try:
                store.set_club_failure("error", stamp)
            except (StoreError, ValueError, TypeError):
                pass
    try:
        store.club_upsert_posts(rows)
        store.touch_club_sources(stamp)
        if everytime_stamped:
            store.set_club_state("everytime-club", stamp)
        if rows:
            print(f"동아리 모집 {len(rows)}건 저장", flush=True)
    except (StoreError, ValueError, TypeError) as exc:
        failed += 1
        board_failed(failures, "club-recruitments", exc)
        print(f"동아리 모집 저장 실패 ({type(exc).__name__})", flush=True)
    return failed


def recently_collected(
    settings: dict,
    store: NoticeStore,
    now: datetime,
    minimum_minutes: int = 25,
    subscribed: set[str] | None = None,
) -> bool:
    """Skip duplicate runs while allowing the 30-minute timer to collect normally."""
    sources = collection_targets(settings, subscribed or set())
    if not sources:
        return False
    for source in sources:
        row = store.source(source["id"]) or {}
        try:
            last = datetime.fromisoformat(row.get("last_success_at") or "")
            age = now - last
            if not last.tzinfo or age < timedelta(0) or age >= timedelta(minutes=minimum_minutes):
                return False
        except (TypeError, ValueError):
            return False
    return True


def main(argv: list[str] | None = None) -> int:
    only = "--jasoseol-only" in (argv if argv is not None else sys.argv[1:])
    url, key = os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SECRET_KEY", "")
    ops = WorkerRun("jasoseol" if only else "crawl")
    store = None
    board_failures: dict[str, str] = {}
    detail_failures: dict[str, int] = {}
    recheck_failures: dict[str, int] = {}
    ops.data.update(
        board_failures=board_failures, detail_failures=detail_failures, recheck_failures=recheck_failures,
    )
    try:
        store = NoticeStore(url, key)
        try:
            settings = yaml.safe_load(Path("config/sources.yaml").read_text(encoding="utf-8"))
            now = datetime.now(KST)
            ops.stage = "board_collection"
            if only:
                # 자소설 중계 서비스: 학교 수집·재확인·정리는 하지 않는다. 중계가 실패하면 exit 1로 끝나
                # OnSuccess(글자 읽기·판정)가 불필요하게 돌지 않고 서비스 실패로 눈에 띈다.
                count, failed = run_external_collection(
                    settings, store, now, jasoseol="only",
                    failures=board_failures, detail_failures=detail_failures,
                )
                if getattr(store, "restricted", False):
                    return RESTRICTED_EXIT
                if failed:
                    ops.fail("BoardFailures")
                print(f"완료: {count}건 확인, 실패 게시판 {failed}개", flush=True)
                return int(failed > 0)
            register_catalog(settings, store)
            try:
                store.mark_on_demand(school_sources(settings))
            except StoreError:
                # 열이 아직 없으면(migration 전) 건너뛴다. 수집에는 영향이 없다.
                print("구독 기반 게시판 표시를 건너뛰었어요", flush=True)
            try:
                store.process_board_requests()
            except StoreError:
                print("게시판 요청 확인을 건너뛰었어요", flush=True)
            try:
                settings["sources"].extend(store.shared_sources())
            except StoreError:
                # Backward compatible until the database migration is installed.
                print("공유 게시판 목록을 불러오지 못했어요", flush=True)
            subscribed = store.subscribed_source_ids()
            if recently_collected(settings, store, now, subscribed=subscribed):
                print("최근에 모든 게시판을 확인해 이번 중복 요청을 건너뛰어요.", flush=True)
                count, failed = 0, 0
            else:
                count, failed = run_collection(
                    settings, store, now, subscribed, failures=board_failures,
                    detail_failures=detail_failures, recheck_failures=recheck_failures,
                )
            # 외부 인턴 공고는 원본처럼 학교 게시판과 독립적으로 시간당 한 번 확인한다.
            # 실패해도 학교 수집 결과와 종료 코드에는 영향을 주지 않는다.
            external_count, external_failed = run_external_collection(
                settings, store, now, jasoseol="skip",
                failures=board_failures, detail_failures=detail_failures,
            )
            count += external_count
            # 동아리 모집은 부가 기능이다. 실패해도 종료 코드와 학교 수집 결과에는 영향을 주지 않는다.
            try:
                run_club_collection(settings, store, now, failures=board_failures)
            except Exception as exc:
                print(f"동아리 모으기 건너뜀 ({type(exc).__name__})", flush=True)
            if failed or external_failed:
                ops.fail("BoardFailures")
            # 구독자 없는 게시판이 기준 시각을 끌어내리지 않게 한다. 실패해도 수집 결과에는 영향이 없다.
            try:
                catalog = [s["id"] for s in school_sources(settings) if s.get("on_demand")]
                # 일시 중지한 외부 게시판(paused)도 수집하지 않으니 같은 방법으로 기준 시각 계산에서 뺀다.
                dormant = [source_id for source_id in catalog if source_id not in subscribed]
                store.clear_dormant(dormant + paused_sources(settings))
            except StoreError as exc:
                print(f"휴면 게시판 정리 건너뜀 ({type(exc).__name__})", flush=True)
            # 보관 기간이 지난 데이터 정리. 실패해도 수집 결과에는 영향이 없다(함수가 아직 없으면 건너뛴다).
            try:
                purged = store.purge_expired()
                if not purged:
                    raise StoreError("invalid purge response")
                deleted = {name: purged[name] for name in PURGE_COUNTS
                           if type(purged.get(name)) is int and purged[name] >= 0}
                ops.data["purge"] = {"ok": True, "counts": deleted}
                if any(deleted.values()):
                    done = ", ".join(f"{name} {value}건" for name, value in deleted.items() if value)
                    print(f"정리: {done}", flush=True)
            except (StoreError, ValueError) as exc:
                ops.data["purge"] = {"ok": False, "kind": error_kind(exc),
                                     "sqlstate": exc.sqlstate if isinstance(exc, StoreError) else None}
                print(f"정리 건너뜀 ({type(exc).__name__})", flush=True)
            ops.data["purge"]["at"] = datetime.now(UTC).isoformat()
        except Exception as exc:
            ops.fail(exc)
            raise
        finally:
            ops.record(store)
            store.close()
    except (OSError, ValueError, yaml.YAMLError, StoreError) as exc:
        if store is not None and getattr(store, "restricted", False):
            return RESTRICTED_EXIT   # 402: 실패(75)로 끝내 OnSuccess 연쇄를 멈춘다
        print(f"수집 설정 오류: {type(exc).__name__}", flush=True)
        return 1
    if getattr(store, "restricted", False):
        return RESTRICTED_EXIT
    print(f"완료: {count}건 확인, 실패 게시판 {failed}개", flush=True)
    return int(failed > 0)


if __name__ == "__main__":
    raise SystemExit(main())
