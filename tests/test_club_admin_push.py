import json

from skku_notice import push_collection as push

APP = "https://skku-notice-platform.pages.dev/"


def claim(*posts, sub="s1"):
    return {
        "claim_token": "t-" + sub, "subscription_id": sub, "user_id": "u1", "endpoint": "https://fcm.googleapis.com/x",
        "p256dh": "p", "auth_secret": "a", "posts": list(posts),
    }


def post(n=1, flagged=False, name="로봇동아리", kind="pending"):
    return {"notice_id": f"review/{n}", "name": name, "category": "중앙동아리",
            "flagged": flagged, "kind": kind}


class Store:
    def __init__(self, pushes=(), mail=()):
        self.alerts = {"pushes": list(pushes), "mail": list(mail)}
        self.marked, self.mailed, self.removed, self.reads = [], [], [], 0

    def club_admin_alerts(self):
        self.reads += 1
        return self.alerts

    def mark_club_admin_push(self, claim, status):
        self.marked.append((claim["claim_token"], status))

    def mark_club_admin_mail(self, ids):
        self.mailed.append(ids)

    def remove_expired(self, subscription_id, user_id):
        self.removed.append(subscription_id)


def run(store, monkeypatch, outcomes, api_key="key", to="ops@example.com", mail="sent"):
    sent, mails = [], []

    def send(subscription, payload, *_):
        sent.append(json.loads(payload))
        return outcomes[len(sent) - 1]

    monkeypatch.setattr(push, "_send_payload", send)
    monkeypatch.setattr(push, "send_feedback_mail", lambda *args: mails.append(args[3]) or mail)
    counts = push.run_club_admin_batch(store, "private", "mailto:a@b.co", api_key, to, "from", APP)
    return counts, sent, mails


def test_grouped_push_has_names_and_categories_only(monkeypatch):
    store = Store([claim(post(1), post(2, True, "성경읽기"))])
    counts, sent, mails = run(store, monkeypatch, ["sent"])
    assert counts["sent"] == 1 and store.marked == [("t-s1", "sent")] and not mails
    assert sent[0]["title"] == "확인할 모집 글 2건"
    assert sent[0]["body"] == "로봇동아리 · 중앙동아리, 성경읽기 · 중앙동아리"
    assert sent[0]["url"] == APP + "?view=settings&section=admin&tab=reports"
    assert sent[0]["tag"] == "club-admin"


def test_titles_for_one_post(monkeypatch):
    assert push.compose_club_admin([post(kind="official")])[0] == "새 모집 글이 올라왔습니다"
    assert push.compose_club_admin([post(flagged=True)])[0] == "확인할 모집 글이 있습니다"
    assert push.compose_club_admin([post(n) for n in range(5)])[1].endswith(" 외 2건")


def test_failed_and_expired_devices(monkeypatch):
    store = Store([claim(post(), sub="s1"), claim(post(), sub="s2")])
    counts, _, _ = run(store, monkeypatch, ["retry", "expired_410"])
    assert counts["retry"] == 1 and counts["expired"] == 1
    assert store.marked == [("t-s1", "failed")] and store.removed == ["s2"]


def test_mail_once_and_quiet_skip_without_setup(monkeypatch):
    store = Store(mail=[post(7)])
    counts, _, mails = run(store, monkeypatch, [])
    assert counts["mailed"] == 1 and store.mailed == [["review/7"]]
    assert "로봇동아리 · 중앙동아리" in mails[0]["text"]
    for kwargs in ({"api_key": ""}, {"to": ""}, {"mail": "retry"}):
        store = Store(mail=[post(7)])
        counts, _, _ = run(store, monkeypatch, [], **kwargs)
        assert counts["mailed"] == 0 and store.mailed == []


def test_nothing_to_do_reads_once(monkeypatch):
    store = Store()
    counts, sent, mails = run(store, monkeypatch, [])
    assert store.reads == 1 and not sent and not mails and counts["sent"] == 0


def test_titles_follow_what_the_admin_has_to_do():
    assert push.compose_club_admin([post(kind="edit")])[0] == "확인할 수정이 있습니다"
    assert push.compose_club_admin([post(kind="official")])[0] == "새 모집 글이 올라왔습니다"
    assert push.compose_club_admin([post(kind="edit"), post(2)])[0] == "확인할 모집 글 2건"


def test_owner_hears_approval_and_rejection(monkeypatch):
    base = {"subscription_id": "s1", "user_id": "u1", "endpoint": "https://fcm.googleapis.com/x",
            "p256dh": "p", "auth_secret": "a"}
    claims = [
        base | {"claim_token": "a", "outcome": "approved", "notice_id": "club-campus/7",
                "title": "로봇동아리 부원 모집"},
        base | {"claim_token": "r", "outcome": "rejected", "notice_id": None, "title": "독서모임 모집 글"},
    ]
    marked, sent = [], []

    class Owners:
        def club_owner_alerts(self):
            return claims

        def mark_club_owner_push(self, claim, status):
            marked.append((claim["claim_token"], status))

    def send(_subscription, payload, *_):
        sent.append(json.loads(payload))
        return "sent"

    monkeypatch.setattr(push, "_send_payload", send)
    counts = push.run_club_owner_batch(Owners(), "private", "mailto:a@b.co", APP)
    assert counts["sent"] == 2 and marked == [("a", "sent"), ("r", "sent")]
    assert [(m["title"], m["url"]) for m in sent] == [
        ("모집 글이 올라갔습니다", APP + "?notice=club-campus%2F7"),
        ("모집 글을 돌려보냈습니다", APP + "?view=settings&section=club"),
    ]
