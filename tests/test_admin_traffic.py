from datetime import UTC, date, datetime

import httpx
import pytest

from skku_notice import admin_traffic as t


def test_parse_cloudflare_sorts_and_counts_visits_and_pageviews():
    payload = {
        "data": {
            "viewer": {
                "accounts": [
                    {
                        "rumPageloadEventsAdaptiveGroups": [
                            {
                                "count": 12,
                                "sum": {"visits": 5},
                                "dimensions": {"hour": "2026-12-12T11:00:00Z"},
                            },
                            {
                                "count": 3,
                                "sum": {"visits": 2},
                                "dimensions": {"hour": "2026-12-12T10:00:00Z"},
                            },
                        ]
                    }
                ]
            }
        },
        "errors": None,
    }
    assert t.parse_cloudflare(payload) == [[1797069600, 2, 3], [1797073200, 5, 12]]


@pytest.mark.parametrize(
    "payload", [{"errors": [{"message": "x"}]}, {"data": {"viewer": {"accounts": []}}}, {}]
)
def test_parse_cloudflare_rejects_bad_payloads(payload):
    with pytest.raises(ValueError):
        t.parse_cloudflare(payload)


def test_parse_search_daily_and_queries():
    daily = t.parse_search_daily(
        {
            "rows": [
                {"keys": ["2026-12-12"], "clicks": 1, "impressions": 9},
                {"keys": ["2026-12-11"], "clicks": 0, "impressions": 2},
            ],
            "metadata": {"firstIncompleteDate": "2026-12-12"},
        }
    )
    assert daily == {
        "rows": [["2026-12-11", 0, 2], ["2026-12-12", 1, 9]],
        "first_incomplete_date": "2026-12-12",
    }
    assert t.parse_search_queries(
        {"rows": [{"keys": ["성균관대 공지"], "clicks": 2, "impressions": 30}]}
    ) == {"rows": [["성균관대 공지", 2, 30]]}
    assert t.parse_search_daily({}) == {"rows": [], "first_incomplete_date": None}


def test_fetch_search_asks_for_dates_then_top_queries():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = request.read().decode()
        seen.append((str(request.url), body))
        return httpx.Response(200, json={"rows": []})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        t.fetch_search(client, "tok", "https://example.pages.dev/", date(2026, 12, 13))
    assert "sites/https%3A%2F%2Fexample.pages.dev%2F/searchAnalytics/query" in seen[0][0]
    assert '"dimensions":["date"]' in seen[0][1].replace(" ", "")
    assert '"rowLimit":10' in seen[1][1].replace(" ", "")


def test_fetch_web_hourly_sends_bearer_and_window():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer tok"
        body = request.read().decode()
        assert "2026-11-29T" in body and "accountTag" in body
        return httpx.Response(
            200, json={"data": {"viewer": {"accounts": [{"rumPageloadEventsAdaptiveGroups": []}]}}}
        )

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert t.fetch_web_hourly(client, "tok", "acc", datetime(2026, 12, 13, 5, 0, tzinfo=UTC)) == {
            "rows": []
        }


def test_parse_cloudflare_rejects_missing_groups_but_accepts_empty():
    base = {"data": {"viewer": {"accounts": [{}]}}}
    with pytest.raises(ValueError):
        t.parse_cloudflare(base)
    base["data"]["viewer"]["accounts"][0]["rumPageloadEventsAdaptiveGroups"] = None
    with pytest.raises(ValueError):
        t.parse_cloudflare(base)
    base["data"]["viewer"]["accounts"][0]["rumPageloadEventsAdaptiveGroups"] = []
    assert t.parse_cloudflare(base) == []


def test_main_fails_when_no_provider_is_configured(monkeypatch, capsys):
    for key in (
        "CF_ANALYTICS_TOKEN",
        "CF_ACCOUNT_ID",
        "GSC_CLIENT_ID",
        "GSC_CLIENT_SECRET",
        "GSC_REFRESH_TOKEN",
        "GSC_SITE_URL",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_SECRET_KEY", "sb_secret_" + "x" * 40)
    assert t.main() == 1
    assert "no provider configured" in capsys.readouterr().err
