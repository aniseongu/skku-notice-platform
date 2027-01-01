import { CLUB_KINDS } from './club-kinds.ts';
// 동아리·학회 모집 글의 링크 검사. apply_url과 원글 주소는 다른 사람이 쓴 글에서 왔으므로 믿지 않고, 아래 조건을 모두 만족할 때만 연다.
function plainHttps(value: string | null | undefined): URL | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  return url;
}

/** 모집 글에 걸린 링크를 열어도 되는지: https이고 계정·포트가 없는 주소만. 올리기 화면의 지원서 검사(safeApplyUrl)보다 넓다. */
export const safeLinkUrl = (value: string | null | undefined): string | null => plainHttps(value)?.href ?? null;

const FORM_HOSTS = new Set(['forms.gle', 'forms.office.com', 'form.naver.com', 'tally.so']);

/** 지원하기 단추로 열어도 되는 지원서 주소(구글·오피스·네이버 폼, Tally, Typeform)만 돌려준다. 아니면 null. */
export function safeApplyUrl(value: string | null | undefined): string | null {
  const url = plainHttps(value);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const ok = FORM_HOSTS.has(host)
    || host.endsWith('.typeform.com')
    || (host === 'docs.google.com' && url.pathname.startsWith('/forms/'));
  return ok ? url.href : null;
}

const INSTAGRAM_POST = /^\/(p|reel)\/[A-Za-z0-9_-]{5,30}\/?$/;

/** 인스타그램 게시물 주소. www.instagram.com의 /p/ 또는 /reel/ 글만 맞다(서버 검사와 같다). */
export function safeInstagramUrl(value: string | null | undefined): string | null {
  const url = plainHttps(value);
  return url && url.hostname.toLowerCase() === 'www.instagram.com' && !url.search && !url.hash && INSTAGRAM_POST.test(url.pathname) ? url.href : null;
}

/** 모집 글의 원문 주소(인스타그램 게시물, 네이버 블로그, 티스토리). 그 밖의 주소는 열지 않고 null. */
export function safeOriginUrl(value: string | null | undefined): string | null {
  const url = plainHttps(value);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  if (host === 'www.instagram.com') return safeInstagramUrl(value);
  return host === 'everytime.kr' || host === 'blog.naver.com' || /^[a-z0-9-]+\.tistory\.com$/.test(host) ? url.href : null;
}

export const CLUB_CATEGORIES = CLUB_KINDS.map((kind) => [kind.id, kind.label] as const);
export type ClubCategory = typeof CLUB_KINDS[number]['id'];
export const CLUB_NAME_MAX = 40;
export const CLUB_TITLE_MAX = 60;
export const CLUB_BODY_MAX = 3000;

/** title이 null이면 아직 고치지 않은 것이라 동아리 이름으로 자동으로 채운다. */
export interface ClubForm { title: string | null; name: string; category: ClubCategory; deadline: string; alwaysOpen: boolean; applyUrl: string; instagramUrl: string; body: string }
export const EMPTY_CLUB_FORM: ClubForm = { title: null, name: '', category: 'central', deadline: '', alwaysOpen: false, applyUrl: '', instagramUrl: '', body: '' };
export type ClubFormErrors = Partial<Record<'title' | 'name' | 'deadline' | 'applyUrl' | 'instagramUrl' | 'body', string>>;

/** 화면에 보이고 보낼 제목. 사용자가 고친 뒤에는 덮어쓰지 않는다. */
export function clubTitle(form: Pick<ClubForm, 'title' | 'name' | 'alwaysOpen'>): string {
  if (form.title !== null) return form.title;
  const name = form.name.trim();
  return name ? `${name} ${form.alwaysOpen ? '상시' : '부원'} 모집` : '';
}

/** 마감 날짜(YYYY-MM-DD)를 그날 밤 11시 59분(한국 시간)으로 바꾼다. */
export function deadlineIso(date: string): string | null {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T23:59:00+09:00`)) ? `${date}T23:59:00+09:00` : null;
}

/** 서버가 거절할 입력을 미리 알려 준다. 문구는 고칠 방법 중심으로 짧게. */
export function validateClubForm(form: ClubForm, now = Date.now(), hasPhotos = false): ClubFormErrors {
  const errors: ClubFormErrors = {};
  const name = form.name.trim();
  const title = clubTitle(form).trim();
  if (!title) errors.title = '제목을 적어 주세요';
  else if (title.length > CLUB_TITLE_MAX || /[<>]/.test(title)) errors.title = `제목은 ${CLUB_TITLE_MAX}자 안에서 < > 없이 적어 주세요`;
  if (name.replace(/[\s\-_.·]/g, '').length < 2) errors.name = '동아리 이름을 2자 이상 적어 주세요';
  else if (name.length > CLUB_NAME_MAX || /[<>]/.test(name)) errors.name = `이름은 ${CLUB_NAME_MAX}자 안에서 < > 없이 적어 주세요`;
  if (!form.alwaysOpen) {
    const iso = deadlineIso(form.deadline);
    const time = iso ? Date.parse(iso) : NaN;
    if (!iso) errors.deadline = '마감일을 고르거나 상시 모집을 켜 주세요';
    else if (time <= now) errors.deadline = '오늘 이후 날짜를 골라 주세요';
    else if (time > now + 400 * 86_400_000) errors.deadline = '마감일은 400일 안에서 골라 주세요';
  }
  if (form.applyUrl.trim() && !safeApplyUrl(form.applyUrl.trim())) errors.applyUrl = '구글·네이버·오피스 폼, Tally, Typeform 주소만 쓸 수 있습니다';
  if (form.instagramUrl.trim() && !safeInstagramUrl(form.instagramUrl.trim())) errors.instagramUrl = 'https://www.instagram.com/p/… 또는 /reel/… 주소만 쓸 수 있습니다';
  if (!form.body.trim() && !hasPhotos) errors.body = '본문을 적거나 사진을 골라 주세요';
  return errors;
}

/** 공식 공고(club_post_official)에 보낼 값. */
export const officialInput = (form: ClubForm) => ({
  title: form.title?.trim() || undefined, body: form.body.trim() || undefined, deadline: form.alwaysOpen ? null : deadlineIso(form.deadline),
  always: form.alwaysOpen, applyUrl: form.applyUrl.trim() || null, instagramUrl: form.instagramUrl.trim() || null, summary: null,
});

/** 서버 오류 코드를 사용자가 고칠 수 있는 말로 바꾼다. */
export function clubErrorMessage(error: { message?: string } | null | undefined): string {
  const text = error?.message ?? '';
  if (text.includes('club_rate_limited')) return '하루에 올릴 수 있는 횟수를 넘었습니다. 내일 다시 올려 주세요';
  if (text.includes('club_invalid_input')) return '입력한 내용을 다시 확인해 주세요';
  if (text.includes('club_not_available')) return '이미 내려갔거나 올린 글이 아닙니다';
  if (text.includes('club_auth_required')) return '로그인한 뒤에 쓸 수 있습니다';
  return '잠시 뒤 다시 시도해 주세요';
}

/** 설정 › 동아리·학회의 "내가 올린 글" 한 줄(club_my_posts). ref는 글 번호이거나, 아직 공개 전인 새 글의 대기 번호다. */
export type MyPostState = 'review' | 'open' | 'edit_review' | 'rejected' | 'closed';
export interface MyClubPost {
  ref: string; noticeId: string | null; title: string; state: MyPostState; reason: string | null; official: boolean;
  clubName: string; category: ClubCategory; deadline: string | null; alwaysOpen: boolean; applyUrl: string; instagramUrl: string;
  body: string; editTitle: string | null;
}
const MY_POST_STATES: readonly string[] = ['review', 'open', 'edit_review', 'rejected', 'closed'];
export function myPostFromRow(row: Record<string, unknown>): MyClubPost {
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  return {
    ref: text(row.ref), noticeId: text(row.notice_id) || null, title: text(row.title),
    state: (MY_POST_STATES.includes(text(row.state)) ? row.state : 'review') as MyPostState, reason: text(row.reason) || null,
    official: row.official === true, clubName: text(row.club_name), category: (text(row.category) || 'unknown') as ClubCategory,
    deadline: text(row.deadline) || null, alwaysOpen: row.always_open === true, applyUrl: text(row.apply_url), instagramUrl: text(row.instagram_url),
    body: [text(row.summary), text(row.story)].filter(Boolean).join('\n\n'), editTitle: text(row.edit_title) || null,
  };
}
/** 저장된 마감 시각의 한국 날짜. */
export const deadlineDate = (iso: string | null) => iso && !Number.isNaN(Date.parse(iso)) ? new Date(Date.parse(iso) + 9 * 3600_000).toISOString().slice(0, 10) : '';
export const editForm = (post: MyClubPost): ClubForm => ({
  title: post.editTitle, name: post.clubName, category: post.category, deadline: deadlineDate(post.deadline), alwaysOpen: post.alwaysOpen,
  applyUrl: post.applyUrl, instagramUrl: post.instagramUrl, body: post.body,
});
export const REJECT_REASONS = [
  ['info', '내용이 부족합니다'], ['not_club', '동아리·학회 모집이 아닙니다'], ['ad', '광고·홍보성 글입니다'],
  ['religion_politics', '종교·정치 관련 글입니다'], ['other', '올리기 어려운 글입니다'],
] as const;
