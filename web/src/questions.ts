import type { SupabaseClient } from '@supabase/supabase-js';
import type { AccountGuard } from './notice-state-sync.ts';
import { AccountChanged } from './team.ts';

// 공고별 댓글(답글 한 단계). 표는 RPC로만 다룬다. 저장은 예전 질문 표(qe_posts)를 그대로 쓴다.
// 읽기 결과에는 작성자 식별자가 없다. 이 모듈은 알려 준 필드만 골라 읽는다.
export const BODY_MAX = 500;
/** 동아리 모집 글에서만 온다. writer는 글을 올린 사람, operator는 승인된 운영진. */
export type CommentRole = 'writer' | 'operator';
/** former_*: 쓴 뒤에 글의 동아리나 작성자가 바뀌었다. */
export type CommentAuthorRole = CommentRole | 'former_writer' | 'former_operator';
/** removed: 지웠거나 신고로 숨긴 댓글의 빈 자리. 남의 답글을 달고만 있고 본문·이름은 없다. */
export interface Comment { id: string; parentId: string | null; body: string; anonNo: number | null; role: CommentAuthorRole | null; createdAt: string; mine: boolean; hidden: boolean; detached: boolean; removed?: 'deleted' | 'hidden' }
export interface Comments {
  /** false면 볼 수 없는 공고라 구역을 그리지 않는다. */
  open: boolean;
  /** 내가 이 글의 글쓴이·운영진이면 그 표시로 댓글이 달린다. 쓰기 전에 알려 준다. */
  viewerRole: CommentRole | null;
  hasOperator: boolean;
  comments: Comment[];
}

export const EMPTY_COMMENTS: Comments = { open: true, viewerRole: null, hasOperator: false, comments: [] };

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const role = (v: unknown): CommentRole | null => (v === 'writer' || v === 'operator' ? v : null);
const authorRole = (v: unknown): CommentAuthorRole | null => (v === 'former_writer' || v === 'former_operator' ? v : role(v));

export function parseComment(row: unknown): Comment | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const anonNo = typeof r.anon_no === 'number' ? r.anon_no : null;
  const removed = r.removed === 'deleted' || r.removed === 'hidden' ? r.removed : undefined;
  if (typeof r.id !== 'string' || typeof r.body !== 'string' || (!removed && anonNo === null && !authorRole(r.role))) return null;
  return { id: r.id, parentId: str(r.parent_id), body: r.body, anonNo, role: authorRole(r.role), createdAt: str(r.created_at) ?? '', mine: r.mine === true, hidden: r.hidden === true, detached: r.detached === true, ...(removed ? { removed } : {}) };
}

export function parseComments(data: unknown): Comments {
  if (!data || typeof data !== 'object') return EMPTY_COMMENTS;
  const r = data as Record<string, unknown>;
  return {
    open: r.open !== false,
    viewerRole: role(r.viewer_role),
    hasOperator: r.has_operator === true,
    comments: (Array.isArray(r.comments) ? r.comments : []).map(parseComment).filter((c): c is Comment => c !== null),
  };
}

export const ROLE_LABEL: Record<CommentAuthorRole, string> = { writer: '글쓴이', operator: '운영진', former_writer: '이전 글쓴이', former_operator: '이전 운영진' };
export const authorName = (comment: Pick<Comment, 'role' | 'anonNo'>): string => (comment.role ? ROLE_LABEL[comment.role] : `익명 ${comment.anonNo}`);

/** 본문 검사: 보이는 글자가 있고 500자 이하. 문제가 없으면 null. */
export function validateCommentBody(raw: string): string | null {
  const body = raw.replace(/\r\n?/g, '\n').trim();
  if (!body) return '댓글을 적어 주세요';
  if (body.length > BODY_MAX) return `${BODY_MAX}자까지 쓸 수 있습니다`;
  return null;
}

const MESSAGES: Record<string, string> = {
  qe_invalid_input: '입력한 내용을 다시 확인해 주세요',
  qe_unsafe_text: '연락처나 링크처럼 쓸 수 없는 내용이 있습니다',
  qe_notice_not_found: '이 글에는 댓글을 남길 수 없습니다',
  qe_parent_unavailable: '답글을 달 수 없는 댓글입니다',
  qe_not_found: '찾을 수 없는 댓글입니다. 새로 고쳐 주세요',
  qe_not_available: '지금은 할 수 없는 일입니다',
  qe_hidden_recently: '잠시 동안은 댓글을 쓸 수 없습니다',
  qe_role_ended: '운영진이 아니어서 고칠 수 없습니다. 지울 수는 있습니다',
  qe_role_changed: '표시되는 이름이 바뀌었습니다. 확인하고 다시 눌러 주세요',
  qe_limit_reached: '더 이상 댓글을 쓸 수 없습니다',
  qe_rate_limited: '요청이 너무 잦습니다. 잠시 뒤 다시 시도해 주세요',
  qe_unauthenticated: '로그인한 뒤에 다시 해 주세요',
};
const FALLBACK_MESSAGE = '잠시 뒤에 다시 시도해 주세요';

export function qeErrorCode(error: unknown): string | null {
  const text = [(error as { message?: unknown } | null)?.message, (error as { details?: unknown } | null)?.details, (error as { hint?: unknown } | null)?.hint]
    .filter((part): part is string => typeof part === 'string').join(' ');
  return /qe_[a-z_]+/.exec(text)?.[0] ?? null;
}
export function qeErrorMessage(error: unknown): string {
  const code = qeErrorCode(error);
  return (code && MESSAGES[code]) || FALLBACK_MESSAGE;
}

/** 댓글 RPC가 운영에 아직 없을 때(함수·표 없음)의 오류인지. 일시적인 오류와 구분한다. */
export function isQeUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  // PGRST202: PostgREST가 함수를 찾지 못했다(웹이 DB보다 먼저 나간 경우).
  return code === '42883' || code === '42P01' || code === 'PGRST202';
}

async function same(guard: AccountGuard): Promise<void> { if (!await guard()) throw new AccountChanged(); }
async function call(client: SupabaseClient, fn: string, args: Record<string, unknown>, guard: AccountGuard): Promise<unknown> {
  await same(guard);
  const { data, error } = await client.rpc(fn, args);
  await same(guard);   // 계정이 바뀐 뒤 늦게 도착한 응답은 버린다
  if (error) throw error;
  return data;
}
const asArray = (data: unknown): unknown[] => (Array.isArray(data) ? data : []);
const invalid = () => Promise.reject(Object.assign(new Error('qe_invalid_input'), { code: '22023' }));

export interface CommentsSessionGuard {
  accessToken: () => Promise<string | null>;
  signal: AbortSignal;
}

/** label: 어디에서 차단했는지(공지 제목·동아리 이름). 작성자는 알 수 없다. */
export interface BlockedAuthor { id: string; createdAt: string; label?: string }

/** 화면이 쓰는 동작 묶음. 시험에서는 같은 모양의 가짜로 바꿀 수 있다. */
export interface CommentsApi {
  listComments(noticeId: string, guard: AccountGuard): Promise<Comments>;
  /** shownRole: 화면이 안내한 표시. 서버 판단과 다르면 올리지 않고 qe_role_changed를 낸다. */
  createComment(noticeId: string, body: string, parentId: string | undefined, guard: CommentsSessionGuard, shownRole: CommentRole | null): Promise<string>;
  editComment(postId: string, body: string, guard: CommentsSessionGuard): Promise<void>;
  deletePost(postId: string, guard: CommentsSessionGuard): Promise<void>;
  report(postId: string, guard: CommentsSessionGuard): Promise<void>;
  blockAuthor(postId: string, guard: CommentsSessionGuard): Promise<string>;
  listBlocks(guard: CommentsSessionGuard): Promise<BlockedAuthor[]>;
  unblock(blockId: string, guard: CommentsSessionGuard): Promise<void>;
}

export function createCommentsApi(client: SupabaseClient): CommentsApi {
  const callWithSession = async (fn: string, args: Record<string, unknown>, guard: CommentsSessionGuard): Promise<unknown> => {
    const token = await guard.accessToken();
    if (!token || guard.signal.aborted) throw new AccountChanged();
    const { data, error } = await client.rpc(fn, args)
      .setHeader('Authorization', `Bearer ${token}`).abortSignal(guard.signal);
    if (guard.signal.aborted) throw new AccountChanged();
    if (error) throw error;
    return data;
  };
  const run = async (fn: string, args: Record<string, unknown>, guard: CommentsSessionGuard) => { await callWithSession(fn, args, guard); };
  return {
    listComments: async (noticeId, guard) => parseComments(await call(client, 'qe_list_comments', { p_notice_id: noticeId }, guard)),
    createComment: async (noticeId, body, parentId, guard, shownRole) => {
      if (validateCommentBody(body)) return invalid();
      const id = await callWithSession('qe_create_question', { p_notice_id: noticeId, p_body: body.trim(), p_parent_id: parentId ?? null, p_expected_role: shownRole ?? 'anon' }, guard);
      return typeof id === 'string' ? id : '';
    },
    editComment: (postId, body, guard) => validateCommentBody(body) ? invalid() : run('qe_edit', { p_post_id: postId, p_body: body.trim() }, guard),
    deletePost: (postId, guard) => run('qe_delete', { p_post_id: postId }, guard),
    report: (postId, guard) => run('qe_report', { p_post_id: postId }, guard),
    blockAuthor: async (postId, guard) => { const id = await callWithSession('qe_block_author', { p_post_id: postId }, guard); return typeof id === 'string' ? id : ''; },
    listBlocks: async (guard) => {
      const data = await callWithSession('qe_list_blocks', {}, guard);
      if (!await guard.accessToken() || guard.signal.aborted) throw new AccountChanged();
      return asArray(data).flatMap((row) => {
        const r = row as Record<string, unknown>;
        return typeof r?.id === 'string' ? [{ id: r.id, createdAt: str(r.created_at) ?? '', ...(str(r.label) ? { label: str(r.label)! } : {}) }] : [];
      });
    },
    unblock: (blockId, guard) => run('qe_unblock', { p_block_id: blockId }, guard),
  };
}

/** 없어진 후기 화면이 이 기기에 남긴 초안(qe-draft:계정:공지)을 지운다. */
export function clearReviewDrafts(): void {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith('qe-draft:')) localStorage.removeItem(key);
  } catch { /* 저장소를 못 쓰면 남은 것도 없다 */ }
}
