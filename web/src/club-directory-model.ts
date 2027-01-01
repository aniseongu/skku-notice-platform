import { CLUB_KINDS } from './club-kinds.ts';
import { COLLEGES } from './skku-programs.ts';
// 동아리 찾기의 순수 규칙: 링크 검사, 상태 이름, 홍보 문구 틀, 오류 문구. 서버(club_link_ok)와 같은 모양만 연다.
export type ClubKind = 'central' | 'college' | 'academic' | 'federation';
export type ClubStatus = 'upcoming' | 'open' | 'closing_soon' | 'closed';
export interface ClubLink { type: string; url: string }
export interface ClubRow {
  id: number; name: string; kind: ClubKind; campus: string | null; org: string | null; summary: string;
  links: ClubLink[]; op_summary: string | null; op_links: ClubLink[];
  /** 이름이 같아 이 줄에 합친 동아리 번호(자기 번호 포함). */
  ids?: number[];
}
export interface ClubOpRequest { id: number; club_id: number | null; new_club_name: string | null; status: string; created_at: string; decided_at: string | null; reject_reason: string | null }
export interface ClubOpen { noticeId: string; status: ClubStatus }

export const CLUBS_COLUMNS = 'id, name, kind, campus, org, summary, links, op_summary, op_links';
export const CLUB_KIND_LABEL = Object.fromEntries(CLUB_KINDS.map((kind) => [kind.id, kind.label])) as Record<ClubKind, string>;
export const LINK_LABEL: Record<string, string> = { instagram: '인스타그램', linktree: '링크트리', homepage: '홈페이지', blog: '블로그' };
export const STATUS_LABEL: Record<ClubStatus, string> = { open: '모집 중', closing_soon: '마감 임박', closed: '마감', upcoming: '곧 시작' };
export const STATUS_CLASS: Record<ClubStatus, string> = { open: 'text-accent', closing_soon: 'text-soon', closed: 'text-ink-3', upcoming: 'text-ink-2' };
export const MESSAGE_MAX = 200;
export const REJECT_MAX = 100;

function https(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 300 || /[\s\\<>"]/.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
}

/** 공식 채널 링크. 종류마다 정해진 호스트와 경로 모양일 때만 주소를 돌려준다(서버 검사와 같은 규칙). */
export function safeClubLink(type: string, value: unknown): string | null {
  const url = https(value);
  if (!url || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase(), path = url.pathname;
  if (type === 'instagram') return host === 'www.instagram.com' && /^\/[A-Za-z0-9._]{1,30}\/?$/.test(path) ? url.href : null;
  if (type === 'linktree') return host === 'linktr.ee' && /^\/[A-Za-z0-9._-]{1,40}\/?$/.test(path) ? url.href : null;
  if (type === 'blog') return (host === 'blog.naver.com' && /^\/[A-Za-z0-9_-]{2,30}\/?$/.test(path)) || (/^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]\.tistory\.com$/.test(host) && /^\/?$/.test(path)) ? url.href : null;
  if (type === 'homepage') return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? url.href : null;
  return null;
}

/** 운영진이 쓴 링크(op_links)가 하나라도 열리면 그것을 먼저 보이고, 아니면 학교 목록의 링크를 쓴다. */
export function clubLinks(row: Pick<ClubRow, 'links' | 'op_links'>): { type: string; label: string; href: string }[] {
  const pick = (list: ClubLink[]) => (Array.isArray(list) ? list : []).flatMap((item) => {
    const href = item && safeClubLink(item.type, item.url);
    return href ? [{ type: item.type, label: LINK_LABEL[item.type] ?? '링크', href }] : [];
  });
  const own = pick(row.op_links);
  return own.length ? own : pick(row.links);
}

export const clubSummary = (row: Pick<ClubRow, 'summary' | 'op_summary'>): string => (row.op_summary ?? row.summary ?? '').trim();

export function matchClub(row: ClubRow, query: string): boolean {
  const squash = (text: string) => text.replace(/\s+/g, '').toLowerCase();
  const q = squash(query);
  return !q || [row.name, row.org ?? '', clubSummary(row)].some((text) => squash(text).includes(q));
}

/** 이름이 같아 합친 줄은 번호가 여럿이다. 하나라도 켜져 있으면 그 줄의 알림은 온다. */
export const clubIds = (row: Pick<ClubRow, 'id' | 'ids'>): number[] => row.ids ?? [row.id];
export const isFollowed = (row: Pick<ClubRow, 'id' | 'ids'>, follows: ReadonlySet<number>): boolean => clubIds(row).some((id) => follows.has(id));

export const clubMeta = (row: ClubRow): string => [CLUB_KIND_LABEL[row.kind], row.campus ? `${row.campus}캠퍼스` : null].filter(Boolean).join(' · ');

export interface ClubGroup { id: string; label: string; rows: ClubRow[] }
const collegeOf = (org: string): string => COLLEGES.find((college) => college.name === org || college.departments.includes(org))?.name ?? org;
/** 동아리 고르기의 묶음 칸: 중앙(캠퍼스별) → 단과대(학교 순서, 학과에 적힌 곳은 그 단과대로) → 학회 → 외부 연합. 빈 묶음은 두지 않는다.
 *  캠퍼스 값은 중앙동아리에만 있다. 단과대 안에서는 같은 소속끼리 붙여 둔다. */
export function groupClubs(rows: readonly ClubRow[]): ClubGroup[] {
  const of = (kind: ClubKind) => rows.filter((row) => row.kind === kind);
  const central = of('central'), college = of('college');
  const rank = (name: string) => { const i = COLLEGES.findIndex((item) => item.name === name); return i < 0 ? COLLEGES.length : i; };
  const colleges = [...new Set(college.map((row) => (row.org ? collegeOf(row.org) : '단과대 동아리')))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'ko'));
  const cell = (label: string, list: ClubRow[]): ClubGroup => ({ id: label, label, rows: list });
  return [
    cell('중앙 · 인사캠', central.filter((row) => row.campus === '인사')),
    cell('중앙 · 자과캠', central.filter((row) => row.campus === '자과')),
    cell('중앙동아리', central.filter((row) => row.campus !== '인사' && row.campus !== '자과')),
    ...colleges.map((name) => cell(name, college.filter((row) => (row.org ? collegeOf(row.org) : '단과대 동아리') === name).sort((a, b) => (a.org ?? '').localeCompare(b.org ?? '', 'ko')))),
    cell('학회', of('academic')),
    cell('외부 연합', of('federation')),
  ].filter((group) => group.rows.length > 0);
}

/** 합친 줄의 모든 번호에 달린 모집 글을 화면에 보이는 줄의 번호로 모은다. */
export function gatherOpen(rows: readonly Pick<ClubRow, 'id' | 'ids'>[], open: ReadonlyMap<number, ClubOpen[]>): ReadonlyMap<number, ClubOpen[]> {
  const merged = new Map(open);
  for (const row of rows) {
    const posts = clubIds(row).flatMap((id) => open.get(id) ?? []);
    if (posts.length) merged.set(row.id, [...new Map(posts.map((post) => [post.noticeId, post])).values()]);
  }
  return merged;
}

/** 이름이 같은 동아리(중앙과 학과에 함께 적힌 곳)는 한 줄로 합친다. 관심 등록한 쪽이 먼저, 없으면 중앙동아리. 모집 글도 그 줄에 모은다. */
export function mergeSameName(clubs: ClubRow[], follows: readonly number[], open: ReadonlyMap<number, ClubOpen[]>): { clubs: ClubRow[]; open: ReadonlyMap<number, ClubOpen[]> } {
  const followed = new Set(follows), groups = new Map<string, ClubRow[]>();
  for (const row of clubs) {
    const key = row.name.trim();
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const rank = (row: ClubRow) => (followed.has(row.id) ? 2 : 0) + (row.kind === 'central' ? 1 : 0);
  const rows = [...groups.values()].map((group) => {
    const kept = [...group].sort((a, b) => rank(b) - rank(a))[0];
    return { ...kept, ids: group.map((row) => row.id) };
  });
  return { clubs: rows, open: gatherOpen(rows, open) };
}

export function clubOpError(error: { message?: string } | null | undefined): string {
  const text = error?.message ?? '';
  if (text.includes('club_follow_limit')) return '알림은 동아리 100곳까지 받을 수 있습니다. 다른 동아리를 꺼 주세요';
  if (text.includes('club_rate_limited')) return '잠시 뒤에 다시 시도해 주세요';
  if (text.includes('club_already_operator')) return '이미 운영진으로 등록된 동아리입니다';
  if (text.includes('club_operator_only')) return '운영진만 쓸 수 있습니다';
  if (text.includes('club_invalid_input')) return '입력한 내용을 다시 확인해 주세요';
  if (text.includes('club_auth_required')) return '로그인한 뒤에 쓸 수 있습니다';
  if (text.includes('club_not_available')) return '이미 처리됐거나 없는 항목입니다';
  return '잠시 뒤 다시 시도해 주세요';
}

const fmtDay = (iso: string) => { const [, m, d] = iso.slice(0, 10).split('-'); return `${Number(m)}월 ${Number(d)}일`; };

/** 에브리타임·인스타그램에 붙여 넣을 홍보 문구. 틀에 값만 채우고 AI·개인 정보는 쓰지 않는다. */
export function promoText(input: { channel: 'everytime' | 'instagram'; club: string; deadline: string | null; always: boolean; applyUrl: string | null; pageUrl: string }): string {
  const when = input.always ? '상시 모집' : input.deadline ? `~ ${fmtDay(input.deadline)}까지` : '';
  const lines = [`[${input.club}] 신입 부원을 모집합니다`];
  if (when) lines.push(`모집 기간: ${when}`);
  if (input.applyUrl) lines.push(`지원 링크: ${input.applyUrl}`);
  lines.push(input.channel === 'everytime' ? `성공 앱에서 알림 받기: ${input.pageUrl}` : `성공 앱에서 알림 받기 (프로필 링크 확인): ${input.pageUrl}`);
  if (input.channel === 'instagram') lines.push('#동아리 #신입부원모집 #성균관대');
  return lines.join('\n');
}

export interface ClubDirState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  clubs: ClubRow[]; follows: ReadonlySet<number>; followBusy: ReadonlySet<number>; open: ReadonlyMap<number, ClubOpen[]>;
  opClubs: ReadonlySet<number>; opReady: boolean; requests: ClubOpRequest[];
  detailId: number | null;
  /** 공지 목록이 오기 전에 읽어 모집 중 표시를 아직 묻지 못했다. */
  openPending: boolean;
  /** 동아리 고르기에서 직접 접거나 펼친 '알림 받는 동아리'. 없으면 펼친다. */
  groups: Readonly<Record<string, boolean>>;
  /** 들어가 있는 묶음 칸. null이면 묶음 고르기. 방문 기록 한 칸과 함께 움직인다. */
  group: string | null;
}
export const emptyClubDir = (): ClubDirState => ({
  status: 'idle', clubs: [], follows: new Set(), followBusy: new Set(), open: new Map(), opClubs: new Set(), opReady: false, requests: [], detailId: null, openPending: false, groups: {}, group: null,
});
