"""관리자 화면의 방문·검색 숫자를 가져와 DB에 남긴다.

- Cloudflare Web Analytics(GraphQL, 읽기 전용 토큰): 최근 14일 시간별 방문·페이지뷰.
- Google Search Console(OAuth 갱신 토큰, 읽기 전용): 최근 28일 일별 클릭·노출과 상위 검색어.
비밀은 서버 환경 파일에서만 읽는다. 한쪽이 실패해도 다른 쪽은 저장하고, 실패한 쪽은 이전 값을 그대로 둔다.
"""

from __future__ import annotations

import json
import os
import sys
from datetime import UTC, date, datetime, timedelta
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx

from skku_notice.scheduled_collection import NoticeStore

CF_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
GSC_BASE = "https://www.googleapis.com/webmasters/v3/sites"
CF_QUERY = (
    "query($a:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){"
    "rumPageloadEventsAdaptiveGroups(limit:1000,orderBy:[datetimeHour_ASC],"
    "filter:{datetime_geq:$s,datetime_leq:$e}){count sum{visits} dimensions{hour:datetimeHour}}}}}"
)


def parse_cloudflare(payload: dict[str, Any]) -> list[list[int]]:
    """GraphQL 응답을 [시각(초), 방문, 페이지뷰] 목록으로 바꾼다. 형식이 다르면 ValueError."""
    if payload.get("errors"):
        raise ValueError("cloudflare_graphql_error")
    accounts = ((payload.get("data") or {}).get("viewer") or {}).get("accounts")
    if not isinstance(accounts, list) or not accounts:
        raise ValueError("cloudflare_no_account")
    groups = accounts[0].get("rumPageloadEventsAdaptiveGroups")
    if not isinstance(groups, list):
        raise ValueError("cloudflare_bad_shape")
    rows = []
    for group in groups:
        hour = datetime.fromisoformat(group["dimensions"]["hour"].replace("Z", "+00:00"))
        rows.append([int(hour.timestamp()), int(group["sum"]["visits"]), int(group["count"])])
    return sorted(rows)


def parse_search_daily(payload: dict[str, Any]) -> dict[str, Any]:
    rows = [
        [row["keys"][0], int(row["clicks"]), int(row["impressions"])] for row in payload.get("rows") or []
    ]
    return {
        "rows": sorted(rows),
        "first_incomplete_date": (payload.get("metadata") or {}).get("firstIncompleteDate"),
    }


def parse_search_queries(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "rows": [
            [row["keys"][0][:100], int(row["clicks"]), int(row["impressions"])]
            for row in payload.get("rows") or []
        ]
    }


def fetch_web_hourly(client: httpx.Client, token: str, account: str, now: datetime) -> dict[str, Any]:
    body = {
        "query": CF_QUERY,
        "variables": {
            "a": account,
            "s": (now - timedelta(days=14)).strftime("%Y-%m-%dT%H:00:00Z"),
            "e": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        },
    }
    response = client.post(CF_GRAPHQL, headers={"Authorization": f"Bearer {token}"}, json=body)
    response.raise_for_status()
    return {"rows": parse_cloudflare(response.json())}


def google_access_token(client: httpx.Client, env: dict[str, str]) -> str:
    response = client.post(
        GOOGLE_TOKEN,
        data={
            "client_id": env["GSC_CLIENT_ID"],
            "client_secret": env["GSC_CLIENT_SECRET"],
            "refresh_token": env["GSC_REFRESH_TOKEN"],
            "grant_type": "refresh_token",
        },
    )
    response.raise_for_status()
    return response.json()["access_token"]


def fetch_search(
    client: httpx.Client, access: str, site: str, today: date
) -> tuple[dict[str, Any], dict[str, Any]]:
    url = f"{GSC_BASE}/{quote(site, safe='')}/searchAnalytics/query"
    headers = {"Authorization": f"Bearer {access}"}
    window = {"startDate": str(today - timedelta(days=27)), "endDate": str(today), "dataState": "all"}
    daily = client.post(url, headers=headers, json={**window, "dimensions": ["date"]})
    daily.raise_for_status()
    queries = client.post(url, headers=headers, json={**window, "dimensions": ["query"], "rowLimit": 10})
    queries.raise_for_status()
    return parse_search_daily(daily.json()), parse_search_queries(queries.json())


def save(store: NoticeStore, key: str, data: dict[str, Any]) -> None:
    store._request(
        "POST",
        "rpc/admin_record_traffic",
        headers={"Prefer": "return=minimal"},
        content=json.dumps({"p_key": key, "p_data": data}),
    )


def main() -> int:
    env = dict(os.environ)
    try:
        store = NoticeStore(env.get("SUPABASE_URL", ""), env.get("SUPABASE_SECRET_KEY", ""))
    except ValueError:
        print("admin traffic: invalid configuration", file=sys.stderr)
        return 1
    attempted = failed = 0
    now = datetime.now(UTC)
    try:
        with httpx.Client(timeout=15) as client:
            if env.get("CF_ANALYTICS_TOKEN") and env.get("CF_ACCOUNT_ID"):
                attempted += 1
                try:
                    save(
                        store,
                        "web_hourly",
                        fetch_web_hourly(client, env["CF_ANALYTICS_TOKEN"], env["CF_ACCOUNT_ID"], now),
                    )
                except Exception as exc:
                    failed += 1
                    print(f"admin traffic: web failed {type(exc).__name__}", file=sys.stderr)
            if all(
                env.get(k)
                for k in ("GSC_CLIENT_ID", "GSC_CLIENT_SECRET", "GSC_REFRESH_TOKEN", "GSC_SITE_URL")
            ):
                attempted += 1
                try:
                    access = google_access_token(client, env)
                    daily, queries = fetch_search(
                        client,
                        access,
                        env["GSC_SITE_URL"],
                        now.astimezone(ZoneInfo("America/Los_Angeles")).date(),
                    )
                    save(store, "search_daily", daily)
                    save(store, "search_queries", queries)
                except Exception as exc:
                    failed += 1
                    print(f"admin traffic: search failed {type(exc).__name__}", file=sys.stderr)
    finally:
        store.close()
    print(f"admin traffic: attempted={attempted} failed={failed}")
    if not attempted:
        print("admin traffic: no provider configured (env files missing?)", file=sys.stderr)
        return 1
    return 1 if failed == attempted else 0


if __name__ == "__main__":
    raise SystemExit(main())
