from datetime import datetime
from pathlib import Path

import pytest

from skku_notice import fetch, jobs
from skku_notice.deadline import KST

NOW = datetime(2026, 11, 3, 12, 0, tzinfo=KST)


def test_linkareer_open_internships_with_deadline():
    calls = []

    def post(url, body, headers):
        calls.append((url, body["variables"]["p"]))
        return {"data": {"activities": {"nodes": [
            {"id": "361803", "title": "AI콘텐츠 인턴 (정규전환형)", "organizationName": "콘레브",
             "recruitStartAt": 1793631600000, "recruitCloseAt": 1801493999999,
             "distinctInternTypes": [{"name": "채용연계형 인턴"}, {"name": "기타"}]},
            {"id": "1", "title": "지난 공고", "organizationName": "A", "recruitCloseAt": 1700000000000},
        ]}}}

    postings = jobs.linkareer(post, NOW, "linkareer-intern")
    assert calls == [(jobs.LK_API, {"page": 1, "pageSize": jobs.LIMIT})]
    assert len(postings) == 1
    notice, deadline = postings[0]
    assert notice.source_id == "linkareer-intern" and notice.title == "[콘레브] AI콘텐츠 인턴 (정규전환형)"
    assert notice.category == "채용연계형 인턴" and notice.url == "https://linkareer.com/activity/361803"
    assert deadline.startswith("2027-")


@pytest.mark.parametrize("url", ["http://api.linkareer.com/x", "https://jasoseol.com/x", "https://api.linkareer.com:8443/x"])
def test_external_fetch_only_allows_the_api(url):
    with pytest.raises(fetch.UnsafeURL):
        fetch.fetch_json_post(url, {}, "ua", 1)


def test_outside_ids_must_be_plain_numbers():
    def post(url, body, headers):
        return {"data": {"activities": {"nodes": [
            {"id": "../../index", "title": "인턴", "recruitCloseAt": 1801493999999},
            {"id": "12 34", "title": "인턴", "recruitCloseAt": 1801493999999},
            {"id": "777", "title": "인턴", "recruitCloseAt": 1801493999999},
        ]}}}

    assert [n.article_no for n, _ in jobs.linkareer(post, NOW)] == ["777"]


def test_public_job_details_keep_text_and_image():
    from pathlib import Path

    fixtures = Path(__file__).parent / "fixtures"
    linkareer = jobs.parse_job_detail((fixtures / "linkareer_view_public.html").read_text(),
                                      "linkareer", "361618", "https://linkareer.com/activity/361618")
    assert len(linkareer.body_text) > 100 and "<p" in linkareer.body_html


def test_job_detail_rejects_unsafe_markup_and_empty_data():
    import json

    markup = ('<p onclick="evil()">본문<script>evil()</script></p>'
              '<a href="javascript:evil()">링크</a>')
    page = {"props": {"pageProps": {"__APOLLO_STATE__": {
        "Activity:7": {"detailText": {"__ref": "ActivityText:7"}},
        "ActivityText:7": {"text": markup},
    }}}}
    payload = json.dumps(page).replace("</", "<\\/")
    html = '<script id="__NEXT_DATA__" type="application/json">' + payload + "</script>"
    detail = jobs.parse_job_detail(html, "linkareer", "7", "https://linkareer.com/activity/7")
    assert "본문" in detail.body_text
    assert not any(word in detail.body_html for word in ("onclick", "javascript:", "<script"))
    with pytest.raises(jobs.ParseError):
        jobs.parse_job_detail('<script id="__NEXT_DATA__">{}</script>', "linkareer", "7", "https://linkareer.com/activity/7")






def test_external_api_malformed_json_is_a_recoverable_fetch_error(monkeypatch):
    import httpx

    real_client = httpx.Client
    monkeypatch.setattr(fetch, "_resolve_addresses", lambda _: {"8.8.8.8"})
    monkeypatch.setattr(fetch.httpx, "Client", lambda **kwargs: real_client(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, text="BROKEN_RESPONSE"))))
    with pytest.raises(fetch.FetchError) as caught:
        fetch.fetch_json_post(jobs.LK_API, {}, "ua", 1)
    assert "BROKEN_RESPONSE" not in str(caught.value)




@pytest.mark.parametrize('collector,response', [
    (jobs.linkareer, {'errors': [{'message': 'temporary'}]}),
    (jobs.linkareer, {'data': {'activities': {}}}),
])
def test_external_invalid_response_is_not_success(collector, response):
    with pytest.raises((KeyError, ValueError)):
        collector(lambda *args: response, NOW)


def test_skku_career_public_list_and_detail():
    fixtures = Path(__file__).parent / 'fixtures'
    html = (fixtures / 'skku_career_intern_list_2026-11-06.html').read_text()
    postings = jobs.skku_career_list(html, NOW, 'skku-career-intern')
    assert len(postings) == 20
    first, deadline = postings[0]
    assert first.article_no == '165070' and '딜로이트' in first.title
    assert first.url.startswith('https://job.skku.edu/Recruit/RecruitView.aspx?rcdx=')
    assert deadline == '2026-11-19T23:59:00+09:00'
    assert postings[2][1] is None
    detail_html = (fixtures / 'skku_career_intern_view_165070_2026-11-06.html').read_text()
    detail = jobs.parse_job_detail(detail_html, 'skku-career-intern', first.article_no, first.url)
    assert '인턴 채용' in detail.body_text
    assert not detail.images
    assert len(detail.attachments) == 2
    assert detail.attachments[0][1].startswith('https://job.skku.edu/upload/Recruit/')
    assert detail.attachments[0][2] == 'DOCX'
    with pytest.raises(jobs.ParseError):
        jobs.skku_career_list('<html></html>', NOW, 'skku-career-intern')


