"""자소설닷컴 수집 중계.

OCI 서버 IP는 Cloudflare가 막지만 GitHub Actions 실행기는 통과한다(사용자가 자소설닷컴 하나만 예외로 허용).
GitHub에는 비밀을 두지 않는다. 서버가 workflow_dispatch로 Actions를 실행시키고, 끝날 때까지 기다린 뒤
결과 artifact(relay.json)를 받아 기존 외부 수집 흐름으로 저장한다.

- `python -m skku_notice.jasoseol_relay fetch --out relay.json`: Actions 안에서 도는 쪽.
- 나머지 함수: 서버 쪽. 토큰은 환경 변수 SKKU_GITHUB_RELAY_TOKEN으로만 읽고 어디에도 출력하지 않는다.
"""

import argparse
import io
import json
import os
import re
import secrets
import time
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import yaml

from skku_notice.fetch import FetchError, fetch_detail_stdlib, fetch_json_post_stdlib
from skku_notice.jobs import JSS_CAL, jasoseol, pick_detail_numbers

TOKEN_ENV = "SKKU_GITHUB_RELAY_TOKEN"
ARTIFACT_NAME = "jasoseol-relay"
RESULT_FILE = "relay.json"
MAX_DETAILS = 5
MAX_HAVE_IDS = 300
MAX_ARCHIVE_BYTES = 5 * 1024 * 1024
MAX_RESULT_BYTES = 8 * 1024 * 1024
MAX_ERROR_CHARS = 120
MAX_AGE = timedelta(minutes=20)
API = "https://api.github.com"
# 아티팩트 내려받기는 서명된 주소로 넘어간다. 이 호스트 계열로만 따라간다.
REDIRECT_SUFFIXES = (".actions.githubusercontent.com", ".blob.core.windows.net", ".githubusercontent.com")
ID_RE = re.compile(r"[0-9]{1,12}")
REQUEST_ID_RE = re.compile(r"[0-9a-f]{32}")
REPO_RE = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
WORKFLOW_RE = re.compile(r"[A-Za-z0-9_.-]+\.ya?ml")
REF_RE = re.compile(r"[A-Za-z0-9_./-]{1,100}")


class RelayError(RuntimeError):
    """The relay run failed. The message never contains the token or response bodies."""


def parse_ids(raw: str, limit: int) -> list[str]:
    """쉼표 목록을 검사한다. 숫자 1~12자리가 아닌 것이 하나라도 있으면 거절하고 개수 상한을 둔다."""
    parts = [part.strip() for part in raw.split(",")] if raw.strip() else []
    if len(parts) > limit or any(not ID_RE.fullmatch(part) for part in parts):
        raise ValueError("invalid id list")
    return list(dict.fromkeys(parts))


# ───────────────────────── Actions 쪽 ─────────────────────────


def build_result(
    request_id: str,
    have_ids: list[str],
    extra_ids: list[str],
    now: datetime,
    post: Callable,
    detail: Callable[[str], str],
    gap: float,
    sleep: Callable[[float], None] = time.sleep,
) -> dict:
    """목록을 한 번 받고, 서버와 같은 순서(최신 먼저)로 본문이 없는 새 글 + extra를 최대 5건 받는다."""
    captured: dict = {}

    def capture(url, body, headers):
        captured["list"] = post(url, body, headers)
        return captured["list"]

    postings = jasoseol(capture, now)
    wanted = pick_detail_numbers(
        [(n.article_no, n.posted_on) for n, _ in postings], set(have_ids), extra_ids, now
    )
    details, errors = {}, {}
    for index, number in enumerate(wanted):
        if index:
            sleep(gap)
        try:
            details[number] = detail(f"https://jasoseol.com/recruit/{number}")
        except FetchError as exc:
            errors[number] = type(exc).__name__
    return {
        "request_id": request_id,
        "fetched_at": now.astimezone(UTC).isoformat(),
        "list": captured["list"],
        "details": details,
        "errors": errors,
    }


def _fetch_main(out: str) -> int:
    request_id = os.environ.get("REQUEST_ID", "")
    try:
        if not REQUEST_ID_RE.fullmatch(request_id):
            raise ValueError("invalid request id")
        have = parse_ids(os.environ.get("HAVE_IDS", ""), MAX_HAVE_IDS)
        extra = parse_ids(os.environ.get("EXTRA_IDS", ""), MAX_DETAILS)
    except ValueError as exc:
        print(f"입력 오류: {exc}", flush=True)
        return 2
    settings = yaml.safe_load(Path("config/sources.yaml").read_text(encoding="utf-8"))
    agent, timeout = settings["user_agent"], float(settings["timeout_seconds"])
    gap = max(1.5, float(settings.get("request_gap_seconds", 1.5)))
    try:
        result = build_result(
            request_id,
            have,
            extra,
            datetime.now(UTC),
            lambda url, body, headers: fetch_json_post_stdlib(url, body, agent, timeout, headers),
            lambda url: fetch_detail_stdlib(url, agent, timeout),
            gap,
        )
    except FetchError as exc:  # UnsafeURL 포함. 실패로 끝내지 않고 서버가 읽을 수 있게 남긴다.
        message = "".join(c for c in str(exc) if c.isprintable())[:MAX_ERROR_CHARS]
        result = {
            "request_id": request_id,
            "fetched_at": datetime.now(UTC).isoformat(),
            "list_error": message,
        }
        Path(out).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        print(f"목록 실패: {message}", flush=True)
        return 0
    Path(out).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    print(f"목록 완료, 본문 {len(result['details'])}건, 실패 {len(result['errors'])}건", flush=True)
    return 0


# ───────────────────────── 서버 쪽 ─────────────────────────


@dataclass(frozen=True)
class RelayConfig:
    token: str
    repo: str
    workflow: str
    ref: str = "main"
    wait_seconds: float = 300
    poll_seconds: float = 8

    def __repr__(self) -> str:  # 토큰이 로그에 나오지 않게 한다.
        return f"RelayConfig(repo={self.repo!r}, workflow={self.workflow!r})"


def relay_enabled(source: dict) -> bool:
    """`relay` 블록이 있고 enabled가 false가 아니면 Actions 중계를 쓴다. 꺼져 있으면 OCI가 직접 수집한다."""
    relay = source.get("relay")
    return isinstance(relay, dict) and relay.get("enabled", True) is not False


def load_config(source: dict, env: dict | None = None) -> RelayConfig | None:
    """토큰이 없으면 None(그 소스만 건너뜀). 설정이 잘못됐으면 ValueError."""
    if not relay_enabled(source):
        return None
    token = (env if env is not None else os.environ).get(TOKEN_ENV, "").strip()
    if not token:
        return None
    relay = source.get("relay") or {}
    repo, workflow, ref = relay.get("repo", ""), relay.get("workflow", ""), relay.get("ref", "main")
    if not (REPO_RE.fullmatch(repo) and WORKFLOW_RE.fullmatch(workflow) and REF_RE.fullmatch(ref)):
        raise ValueError("invalid relay settings")
    return RelayConfig(
        token,
        repo,
        workflow,
        ref,
        float(relay.get("wait_seconds", 300)),
        min(10.0, max(5.0, float(relay.get("poll_seconds", 8)))),
    )


@dataclass
class RelayResult:
    list_data: dict
    details: dict[str, str]
    errors: dict[str, str]

    def post(self, url: str, body: dict, headers: dict) -> dict:
        if url != JSS_CAL:
            raise FetchError("relay: 알 수 없는 요청")
        return self.list_data

    def detail(self, url: str, agent: str = "", timeout: float = 0) -> str:
        match = re.fullmatch(r"https://jasoseol\.com/recruit/([0-9]{1,12})", url)
        if not match or match.group(1) not in self.details:
            raise FetchError("relay: 본문을 받지 못했어요")
        return self.details[match.group(1)]


def _headers(cfg: RelayConfig) -> dict:
    return {
        "Authorization": f"Bearer {cfg.token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "skku-notice-platform-relay",
    }


def _api(client: httpx.Client, cfg: RelayConfig, method: str, path: str, **kwargs) -> httpx.Response:
    try:
        return client.request(method, f"{API}{path}", headers=_headers(cfg), **kwargs)
    except httpx.HTTPError as exc:
        raise RelayError(f"GitHub 요청 실패 ({type(exc).__name__})") from None


def dispatch(
    client: httpx.Client, cfg: RelayConfig, request_id: str, have: list[str], extra: list[str], now: datetime
) -> int:
    """workflow_dispatch를 실행하고 run ID를 돌려준다.

    return_run_details=true면 200 응답에 workflow_run_id가 온다(GitHub changelog 2026-02-19,
    REST "Create a workflow dispatch event"). 응답에 없으면 run-name의 request_id로 찾는다.
    """
    body = {
        "ref": cfg.ref,
        "return_run_details": True,
        "inputs": {"request_id": request_id, "have_ids": ",".join(have), "extra_ids": ",".join(extra)},
    }
    response = _api(
        client, cfg, "POST", f"/repos/{cfg.repo}/actions/workflows/{cfg.workflow}/dispatches", json=body
    )
    if response.status_code not in (200, 204):
        raise RelayError(f"workflow 실행 요청 실패 (HTTP {response.status_code})")
    if response.status_code == 200:
        try:
            run_id = int(response.json()["workflow_run_id"])
            if run_id > 0:
                return run_id
        except (ValueError, KeyError, TypeError):
            pass
    deadline = time.monotonic() + 60
    since = (now - timedelta(minutes=5)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    while True:
        listing = _api(
            client,
            cfg,
            "GET",
            f"/repos/{cfg.repo}/actions/workflows/{cfg.workflow}/runs",
            params={"event": "workflow_dispatch", "created": f">={since}", "per_page": "20"},
        )
        if listing.status_code == 200:
            for run in listing.json().get("workflow_runs", []):
                if request_id in str(run.get("name") or run.get("display_title") or ""):
                    return int(run["id"])
        if time.monotonic() >= deadline:
            raise RelayError("실행한 workflow를 찾지 못했어요")
        time.sleep(cfg.poll_seconds)


def wait_for_run(client: httpx.Client, cfg: RelayConfig, run_id: int) -> None:
    deadline = time.monotonic() + cfg.wait_seconds
    while True:
        response = _api(client, cfg, "GET", f"/repos/{cfg.repo}/actions/runs/{run_id}")
        if response.status_code == 200:
            run = response.json()
            if run.get("status") == "completed":
                if run.get("conclusion") != "success":
                    raise RelayError(f"workflow 실패 ({run.get('conclusion')})")
                return
        # 실행 요청 직후에는 새 실행을 못 찾아 404가 잠깐 온다(2026-12-01 운영에서 1초 만에 실패).
        elif response.status_code not in (404, 500, 502, 503, 504):
            raise RelayError(f"workflow 상태 확인 실패 (HTTP {response.status_code})")
        if time.monotonic() >= deadline:
            raise RelayError("workflow 시간 초과")
        time.sleep(cfg.poll_seconds)


def _redirect_ok(location: str) -> bool:
    parts = urlsplit(location)
    host = (parts.hostname or "").lower()
    return (
        parts.scheme == "https"
        and parts.port in (None, 443)
        and not parts.username
        and any(host.endswith(suffix) for suffix in REDIRECT_SUFFIXES)
    )


def download_artifact(client: httpx.Client, cfg: RelayConfig, run_id: int) -> bytes:
    listing = _api(client, cfg, "GET", f"/repos/{cfg.repo}/actions/runs/{run_id}/artifacts")
    if listing.status_code != 200:
        raise RelayError(f"artifact 목록 실패 (HTTP {listing.status_code})")
    found = [
        a
        for a in listing.json().get("artifacts", [])
        if a.get("name") == ARTIFACT_NAME and not a.get("expired")
    ]
    if len(found) != 1:
        raise RelayError("artifact가 없거나 여러 개예요")
    artifact_id = int(found[0]["id"])
    first = _api(
        client, cfg, "GET", f"/repos/{cfg.repo}/actions/artifacts/{artifact_id}/zip", follow_redirects=False
    )
    if first.status_code != 302:
        raise RelayError(f"artifact 받기 실패 (HTTP {first.status_code})")
    location = first.headers.get("location", "")
    if not _redirect_ok(location):
        raise RelayError("허용하지 않은 artifact 주소예요")
    chunks, size = [], 0
    try:
        # 서명된 주소에는 토큰을 보내지 않는다.
        with client.stream(
            "GET", location, headers={"User-Agent": "skku-notice-platform-relay"}, follow_redirects=False
        ) as response:
            if response.status_code != 200:
                raise RelayError(f"artifact 받기 실패 (HTTP {response.status_code})")
            for chunk in response.iter_bytes():
                size += len(chunk)
                if size > MAX_ARCHIVE_BYTES:
                    raise RelayError("artifact가 너무 커요")
                chunks.append(chunk)
    except httpx.HTTPError as exc:
        raise RelayError(f"artifact 받기 실패 ({type(exc).__name__})") from None
    return b"".join(chunks)


def parse_archive(archive: bytes, request_id: str, now: datetime) -> RelayResult:
    try:
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            infos = bundle.infolist()
            if [i.filename for i in infos] != [RESULT_FILE] or infos[0].file_size > MAX_RESULT_BYTES:
                raise RelayError("artifact 내용이 올바르지 않아요")
            raw = bundle.open(infos[0]).read(MAX_RESULT_BYTES + 1)
        if len(raw) > MAX_RESULT_BYTES:
            raise RelayError("artifact 내용이 너무 커요")
        data = json.loads(raw)
        list_error = data.get("list_error") if isinstance(data, dict) else None
        if list_error is None and (
            data["request_id"] != request_id
            or not isinstance(data["list"], dict)
            or not isinstance(data["details"], dict)
            or not isinstance(data["errors"], dict)
        ):
            raise RelayError("요청과 맞지 않는 결과예요")
        if list_error is not None and data["request_id"] != request_id:
            raise RelayError("요청과 맞지 않는 결과예요")
        fetched = datetime.fromisoformat(data["fetched_at"])
        if fetched.tzinfo is None or not (timedelta(minutes=-2) <= now - fetched <= MAX_AGE):
            raise RelayError("오래된 결과예요")
        if list_error is not None:
            message = "".join(c for c in str(list_error) if c.isprintable())[:MAX_ERROR_CHARS]
            raise RelayError(f"자소설 목록 실패 ({message})")
        details = {k: v for k, v in data["details"].items() if ID_RE.fullmatch(str(k)) and isinstance(v, str)}
        return RelayResult(data["list"], details, {str(k): str(v) for k, v in data["errors"].items()})
    except RelayError:
        raise
    except (zipfile.BadZipFile, ValueError, KeyError, TypeError, OSError) as exc:
        raise RelayError(f"artifact를 읽지 못했어요 ({type(exc).__name__})") from None


def run_relay(
    cfg: RelayConfig,
    have_ids: list[str],
    extra_ids: list[str],
    now: datetime | None = None,
    client: httpx.Client | None = None,
) -> RelayResult:
    """dispatch → 끝날 때까지 기다림 → artifact 받기 → 검사. 실패는 모두 RelayError."""
    have = have_ids[:MAX_HAVE_IDS]
    extra = extra_ids[:MAX_DETAILS]
    own = client is None
    client = client or httpx.Client(timeout=30)
    try:
        request_id = secrets.token_hex(16)
        run_id = dispatch(client, cfg, request_id, have, extra, now or datetime.now(UTC))
        wait_for_run(client, cfg, run_id)
        archive = download_artifact(client, cfg, run_id)
        return parse_archive(archive, request_id, datetime.now(UTC))
    except (AttributeError, TypeError, KeyError, IndexError, ValueError) as exc:
        # GitHub 응답 모양이 예상과 다를 때도 서비스가 죽지 않게 한다(메시지에 응답 내용·토큰을 넣지 않는다).
        raise RelayError(f"GitHub 응답 형식 오류 ({type(exc).__name__})") from None
    finally:
        if own:
            client.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="jasoseol_relay")
    sub = parser.add_subparsers(dest="command", required=True)
    fetch = sub.add_parser("fetch")
    fetch.add_argument("--out", default=RESULT_FILE)
    args = parser.parse_args(argv)
    return _fetch_main(args.out)


if __name__ == "__main__":
    raise SystemExit(main())
