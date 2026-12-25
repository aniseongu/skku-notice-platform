import type { SupabaseClient } from '@supabase/supabase-js';
import { CLUBS_COLUMNS, type ClubOpRequest, type ClubOpen, type ClubRow, type ClubStatus } from './club-directory-model';

type Client = SupabaseClient | null;
const need = (client: Client): SupabaseClient => { if (!client) throw new Error('club_auth_required'); return client; };
const ok = <T>(result: { data: T; error: { message?: string } | null }): T => { if (result.error) throw result.error; return result.data; };
const list = (data: unknown): Record<string, unknown>[] => Array.isArray(data) ? data as Record<string, unknown>[] : [];
const STATUSES = new Set(['upcoming', 'open', 'closing_soon', 'closed']);

export interface LastPost { apply_url: string | null; instagram_url: string | null; summary: string | null; always_open: boolean; posted_on: string | null; body?: string | null; title?: string | null }
export interface ClubApi {
  loadClubs(): Promise<ClubRow[]>;
  loadFollows(): Promise<number[]>;
  /** 켠 동아리의 이름. 이름이 같은 동아리를 한 곳으로 세는 데만 쓴다. */
  loadFollowNames(): Promise<string[]>;
  /** 모집 중인 글(곧 시작·모집 중·마감 임박)을 동아리별로. 작은 두 조회를 세션에 한 번만 한다. */
  loadOpen(noticeIds: readonly string[]): Promise<Map<number, ClubOpen[]>>;
  /** 주어진 글 가운데 상시 모집인 글 번호. */
  alwaysOpen(noticeIds: readonly string[]): Promise<string[]>;
  follow(userId: string, clubId: number): Promise<void>;
  unfollow(userId: string, clubId: number): Promise<void>;
  myOperatorClubs(): Promise<number[]>;
  myOperatorRequests(): Promise<ClubOpRequest[]>;
  requestOperator(clubId: number | null, newName: string | null, message: string): Promise<number>;
  updateProfile(clubId: number, summary: string, links: { type: string; url: string }[]): Promise<void>;
  postOfficial(clubId: number, input: { deadline: string | null; always: boolean; applyUrl: string | null; instagramUrl: string | null; summary: string | null; body?: string; title?: string }): Promise<string>;
  lastPost(clubId: number): Promise<LastPost | null>;
  followerCount(clubId: number): Promise<number>;
  closeRecruitment(noticeId: string): Promise<void>;
  confirmOpen(noticeId: string): Promise<void>;
  noticeStatus(noticeId: string): Promise<{ status: ClubStatus; needsConfirm: boolean } | null>;
}

export function makeClubApi(get: () => Client): ClubApi {
  const rpc = async <T>(name: string, args?: Record<string, unknown>): Promise<T> => ok(await need(get()).rpc(name, args) as { data: T; error: { message?: string } | null });
  return {
    async loadClubs() {
      const data = ok(await need(get()).from('clubs').select(CLUBS_COLUMNS).is('removed_at', null).is('flagged', null).order('name').limit(400));
      return list(data).map((row) => ({ ...row, id: Number(row.id), summary: String(row.summary ?? ''), links: Array.isArray(row.links) ? row.links : [], op_links: Array.isArray(row.op_links) ? row.op_links : [], op_summary: typeof row.op_summary === 'string' ? row.op_summary : null }) as unknown as ClubRow);
    },
    async loadFollows() {
      return list(ok(await need(get()).from('user_club_follows').select('club_id').limit(100))).map((row) => Number(row.club_id));
    },
    async loadFollowNames() {
      return list(ok(await need(get()).from('user_club_follows').select('clubs(name)').limit(100))).map((row) => String((row.clubs as { name?: string } | null)?.name ?? '').trim());
    },
    async loadOpen(noticeIds) {
      const client = need(get());
      const [meta, status] = await Promise.all([
        client.from('notice_club_meta').select('notice_id, club_id').not('club_id', 'is', null).limit(1000),
        client.from('club_notice_status').select('notice_id, status').in('status', ['upcoming', 'open', 'closing_soon']).limit(1000),
      ]);
      const live = new Map(list(ok(status)).map((row) => [String(row.notice_id), String(row.status)]));
      const known = new Set(noticeIds);
      const out = new Map<number, ClubOpen[]>();
      for (const row of list(ok(meta))) {
        const id = String(row.notice_id), state = live.get(id);
        if (!state || !STATUSES.has(state) || !known.has(id)) continue;
        const clubId = Number(row.club_id);
        out.set(clubId, [...(out.get(clubId) ?? []), { noticeId: id, status: state as ClubStatus }]);
      }
      return out;
    },
    async alwaysOpen(noticeIds) {
      const data = ok(await need(get()).from('notice_club_meta').select('notice_id').eq('always_open', true).in('notice_id', noticeIds.slice(0, 200)));
      return list(data).map((row) => String(row.notice_id));
    },
    async follow(userId, clubId) { ok(await need(get()).from('user_club_follows').insert({ user_id: userId, club_id: clubId })); },
    async unfollow(userId, clubId) { ok(await need(get()).from('user_club_follows').delete().eq('user_id', userId).eq('club_id', clubId)); },
    async myOperatorClubs() {
      const data = await rpc<unknown>('club_my_operator_clubs');
      return (Array.isArray(data) ? data : []).map((value) => Number(value && typeof value === 'object' ? Object.values(value)[0] : value)).filter(Number.isFinite);
    },
    async myOperatorRequests() { return list(await rpc('club_my_operator_requests')).map((row) => ({ ...row, id: Number(row.id), club_id: row.club_id == null ? null : Number(row.club_id) }) as unknown as ClubOpRequest); },
    async requestOperator(clubId, newName, message) { return Number(await rpc('club_request_operator', { p_club_id: clubId, p_new_club_name: newName, p_message: message })); },
    async updateProfile(clubId, summary, links) { await rpc('club_update_profile', { p_club_id: clubId, p_summary: summary, p_links: links }); },
    async postOfficial(clubId, input) {
      return String(await rpc('club_post_official', { p_club_id: clubId, p_deadline: input.deadline, p_always_open: input.always, p_apply_url: input.applyUrl, p_instagram_url: input.instagramUrl, p_summary: input.summary, ...(input.body ? { p_body: input.body } : {}), ...(input.title ? { p_title: input.title } : {}) }));
    },
    async lastPost(clubId) { return list(await rpc('club_last_post', { p_club_id: clubId }))[0] as unknown as LastPost ?? null; },
    async followerCount(clubId) { return Number(await rpc('club_follower_count', { p_club_id: clubId })); },
    async closeRecruitment(noticeId) { await rpc('club_close_recruitment', { p_notice_id: noticeId }); },
    async confirmOpen(noticeId) { await rpc('club_confirm_open', { p_notice_id: noticeId }); },
    async noticeStatus(noticeId) {
      const row = ok(await need(get()).from('club_notice_status').select('status, needs_confirm').eq('notice_id', noticeId).maybeSingle()) as { status?: string; needs_confirm?: boolean } | null;
      return row?.status && STATUSES.has(row.status) ? { status: row.status as ClubStatus, needsConfirm: row.needs_confirm === true } : null;
    },
  };
}
