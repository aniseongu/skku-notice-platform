import { useEffect } from 'react';
import type { AppController } from './app-controller';
import { REJECT_REASONS, type MyClubPost } from './club-apply';
import { GHOST_BUTTON, SECTION_NOTE, STATUS_META } from './cls';
import { MoreMenu } from './more-menu';

const STATE = {
  review: ['확인 중', 'text-ink-2'], open: ['올라감', 'text-accent'], edit_review: ['수정 확인 중', 'text-ink-2'],
  rejected: ['돌려보냄', 'text-danger'], closed: ['마감', 'text-ink-3'],
} as const;
const ROW = 'flex min-h-[48px] w-full items-center justify-between gap-[12px] py-[8px] text-left text-[15px] text-ink';

/** 내가 올린 글 한 줄: 제목(공개된 글은 누르면 상세) · 상태 · 고치기 · ⋯(마감·내리기). */
function Row({ app, post, onOpen }: { app: AppController; post: MyClubPost; onOpen?: (post: MyClubPost) => void }) {
  const [label, tone] = STATE[post.state];
  const reason = post.state === 'rejected' ? REJECT_REASONS.find(([id]) => id === post.reason)?.[1] : undefined;
  const title = <><span className="min-w-0 [overflow-wrap:anywhere]">{post.title}</span><span className={`${STATUS_META} ${tone}`}>{label}</span></>;
  const id = post.noticeId;
  return <li className="border-b border-line py-[4px] last:border-b-0">
    {id ? <button type="button" className={`${ROW} [@media(hover:hover)]:hover:bg-hover active:bg-hover cursor-pointer rounded-sm border-0 bg-transparent px-0`} onClick={() => { if (onOpen) onOpen(post); else void app.openMyClubPost(id); }}>{title}</button>
      : <div className={ROW}>{title}</div>}
    {reason ? <p className="m-0 text-[13px] leading-[19px] text-ink-2">{reason}{id ? '. 앞 내용은 그대로 보입니다' : ''}</p> : null}
    <div className="flex items-center gap-[8px] py-[4px]">
      {post.state === 'closed' ? null : <button type="button" className={GHOST_BUTTON} onClick={() => app.openClubForm(post)}>고치기</button>}
      <MoreMenu actions={[
        ...(id && (post.state === 'edit_review' || post.state === 'rejected') ? [{ label: '수정 취소', confirm: { question: '고친 내용을 버릴까요?', label: '수정 취소' }, run: () => app.cancelClubEdit(id) }] : []),
        ...(id && post.state !== 'closed' ? [{ label: '마감', confirm: { question: '이 모집을 마감할까요?', label: '마감' }, run: () => app.closeClubPost(id) }] : []),
        { label: '내리기', confirm: { question: '이 글을 내릴까요?', label: '내리기' }, run: () => app.withdrawClub(post.ref) },
      ]} />
    </div>
  </li>;
}

/** 내가 올린 글 목록. 보일 때 한 번 읽는다. */
export function MyClubPosts({ app, onOpen }: { app: AppController; onOpen?: (post: MyClubPost) => void }) {
  useEffect(() => { void app.loadClubPosts(); }, [app.authUserId]);   // eslint-disable-line react-hooks/exhaustive-deps
  const posts = app.clubPosts;
  if (posts.status === 'error') return <div className="flex flex-col items-start pb-[12px]">
    <p className="field-note error m-0 pt-[16px] pb-[12px] text-[14px] leading-[20px] text-danger" role="alert">내가 올린 글을 불러오지 못했습니다</p>
    <button type="button" className={GHOST_BUTTON} onClick={() => { void app.loadClubPosts(); }}>다시 불러오기</button>
  </div>;
  if (posts.status !== 'ready') return <p className={SECTION_NOTE} role="status">불러오는 중</p>;
  // 빈 상태는 위의 선과 아래에서 같은 만큼 띄운다.
  if (!posts.rows.length) return <p className="settings-lead m-0 border-t border-line py-[20px] text-[14px] leading-[20px] text-ink-2">아직 올린 글이 없습니다</p>;
  return <ul className="rule-list m-0 grid list-none border-t border-line p-0">{posts.rows.map((post) => <Row key={post.ref} app={app} post={post} onOpen={onOpen} />)}</ul>;
}
