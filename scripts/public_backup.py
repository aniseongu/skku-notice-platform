#!/usr/bin/env python3
# ruff: noqa: E501
"""Supabase가 막혔을 때 보여 줄 공지 복사본을 만든다(정적 파일, Cloudflare Pages `skku-notice-backup`).

누구나 볼 수 있는 범위만 담는다: get_public_sitemap과 같은 조건(동아리 제외, 비공개 본문 제외, 만료 제외)이고
한 건의 열은 비로그인 공유 화면이 쓰는 get_public_notice와 같다(읽기 전용 역할은 그 함수를 부를 수 없어 표에서 읽는다). 사용자 데이터는 읽지 않는다.

사용: python3 scripts/public_backup.py <빈 출력 폴더>
      wrangler pages deploy <출력 폴더> --project-name skku-notice-backup --branch main --force
      (--force가 없으면 wrangler가 Workers로 넘겨 다른 주소에 올린다)
출력은 저장소에 커밋하지 않는다(저장소가 공개다).
"""
import json
import re
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

PROJECT = "puspyfotjyxyhchbiudi"
PAGE = 400
ELIGIBLE = """from public.platform_notices n join public.platform_sources s on s.id = n.source_id
 where not s.club and not s.body_private and (n.expires_at is null or n.expires_at >= now())"""
NOTICE_ID = re.compile(r"[a-z0-9-]+/[0-9]+")


def query(sql: str) -> list[dict]:
    done = subprocess.run(["supabase", "db", "query", f"--remote={PROJECT}", "--read-only", sql],
                          capture_output=True, text=True, timeout=90, check=False)
    start = done.stdout.find("{")
    if done.returncode or '"rows"' not in done.stdout:
        raise SystemExit(f"조회 실패: {(done.stdout or done.stderr)[-300:]}")
    return json.loads(done.stdout[start:done.stdout.rfind("}") + 1])["rows"]


def main(out: Path) -> None:
    if out.exists() and any(out.iterdir()):
        raise SystemExit("출력 폴더가 비어 있지 않다")
    sources = query("select id, name, url, external, coop, last_success_at from public.platform_sources s "
                    "where not club and not body_private order by id")
    listed, last = [], ""
    while True:
        rows = query(
            f"""with r as (select n.id, n.source_id, s.name as source_name, s.external, n.title, n.category, n.url,
              n.posted_on, n.deadline, n.body, n.body_html, n.attachments, s.coop, s.body_private,
              n.first_seen, n.fetched_at, n.expires_at {ELIGIBLE} and n.id > '{last}' order by n.id limit {PAGE})
            select coalesce(jsonb_agg(to_jsonb(r) order by r.id), '[]'::jsonb) as v, max(r.id) as last from r""")[0]
        if not rows["v"]:
            break
        for row in rows["v"]:
            if row.get("body_private") or not NOTICE_ID.fullmatch(row["id"]):
                continue
            row["attachments"] = [
                {k: f[k] for k in ("name", "url", "type", "size") if f.get(k) is not None}
                for f in row["attachments"] or []
                if isinstance(f.get("name"), str) and re.match(r"https?://", str(f.get("url")), re.I)]
            path = out / "v1" / "n" / f"{row['id']}.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(row, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            listed.append({
                "id": row["id"], "source_id": row["source_id"], "article_no": row["id"].split("/")[1],
                "title": row["title"], "category": row["category"], "url": row["url"], "posted_on": row["posted_on"],
                "pinned": False, "deadline": row["deadline"], "first_seen": row["first_seen"],
                "expires_at": row["expires_at"]})
        last = rows["last"]
    used = {row["source_id"] for row in listed}
    sources = [s for s in sources if s["id"] in used]
    listed.sort(key=lambda r: (r["posted_on"], r["first_seen"] or "", r["id"]), reverse=True)
    saved = max((s["last_success_at"] for s in sources if s["last_success_at"]), default=datetime.now(UTC).isoformat())
    feed = {"version": 1, "generated_at": saved, "notices": listed, "sources": [
        {"id": s["id"], "name": s["name"], "url": s["url"],
         **({"external": True} if s["external"] else {}), **({"coop": True} if s["coop"] else {})} for s in sources]}
    (out / "v1" / "notices.json").write_text(json.dumps(feed, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (out / "robots.txt").write_text("User-agent: *\nDisallow: /\n")
    (out / "index.html").write_text("<!doctype html><meta name=robots content=noindex><title>-</title>")
    (out / "404.html").write_text("<!doctype html><meta name=robots content=noindex><title>-</title>")
    (out / "_headers").write_text("/*\n  Access-Control-Allow-Origin: *\n  X-Content-Type-Options: nosniff\n"
                                  "  X-Robots-Tag: noindex\n  Cache-Control: public, max-age=300\n")
    print(f"공지 {len(listed)}건, 게시판 {len(sources)}곳, 기준 {saved}")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
