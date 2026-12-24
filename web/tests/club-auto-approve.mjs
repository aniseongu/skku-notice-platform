/** 승인 절차(20261227200000)를 다루지 않는 시험용: 올리면 관리자가 곧바로 승인한 것처럼 만든다.
 *  표시 검사에 걸린 글은 숨김 게시판에 있는 상태(관리자가 숨긴 것과 같다)로 만든다. 승인 절차 자체는 club-approval-db.test.mjs가 본다. */
export async function autoApprove(db, { studentPhotos = false } = {}) {
  // 사진 저장 규칙(이름·개수·크기) 시험은 공개 글에 바로 붙이는 길로 본다. 운영에서 그 길은 공식 공고뿐이고, 학생 글 사진은 승인 시험이 본다.
  if (studentPhotos) await db.exec(`create or replace function public.club_media_can_write(p_notice_id text) returns boolean
    language sql stable security definer set search_path = '' as $$
      select case when p_notice_id like 'review/%' then false else public.club_post_visible(p_notice_id) and exists (
        select 1 from public.notice_club_meta m
         where m.notice_id = p_notice_id and m.closed_at is null and (m.ends_at is null or m.ends_at > now())
           and not exists (select 1 from public.club_reports r where r.notice_id = p_notice_id)
           and case when m.official then public.club_is_operator(m.club_id)
                    else exists (select 1 from public.club_submissions s where s.notice_id = m.notice_id
                                  and s.submitted_by = auth.uid() and s.created_at > now() - interval '1 hour') end) end;
    $$;`);
  await db.exec(`
    alter function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text, boolean) rename to club_submit_raw;
    alter function public.club_post_official(bigint, timestamptz, boolean, text, text, text, text, text) rename to club_official_raw;
    create function public.test_approve(p_ref text) returns text language plpgsql security definer as $$
    declare f text; nid text;
    begin
      if p_ref not like 'review/%' then return p_ref; end if;
      select flagged into f from public.club_pending where id = p_ref;
      nid := public.club_publish(p_ref);
      if f is not null then
        update public.platform_notices set source_id = 'club-flagged' where id = nid;
        update public.notice_club_meta set flagged = f where notice_id = nid;
      end if;
      return nid;
    end $$;
    create function public.club_submit_recruitment(
      p_club_name text, p_category text, p_deadline timestamptz, p_always_open boolean, p_apply_url text, p_instagram_url text,
      p_summary text, p_body text default null, p_title text default null, p_photos boolean default false) returns text
      language sql security definer as $$ select public.test_approve(public.club_submit_raw($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)) $$;
    create function public.club_post_official(
      p_club_id bigint, p_deadline timestamptz, p_always_open boolean, p_apply_url text, p_instagram_url text, p_summary text,
      p_body text default null, p_title text default null) returns text
      language sql security definer as $$ select public.test_approve(public.club_official_raw($1,$2,$3,$4,$5,$6,$7,$8)) $$;
    revoke all on function public.test_approve(text),
      public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text, boolean),
      public.club_post_official(bigint, timestamptz, boolean, text, text, text, text, text) from public, anon;
    grant execute on function
      public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text, boolean),
      public.club_post_official(bigint, timestamptz, boolean, text, text, text, text, text) to authenticated, service_role;
  `);
}
