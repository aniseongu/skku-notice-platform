import { useEffect, useRef, useState } from 'react';
import { BADGE, DETAIL_SECTION, FORM_ACTIONS, GHOST_BUTTON, NOTE_TEXT, SECTION_TITLE, SETTINGS_INPUT, SOLID_BUTTON, TEXT_BUTTON } from './cls';
import { MoreMenu } from './more-menu';
import { BODY_MAX, ROLE_LABEL, authorName, validateCommentBody, type Comment, type Comments } from './questions';

export interface CommentsModel {
  key: string;
  /** 댓글 알림으로 들어왔다. 그 자리로 스크롤한다. */
  focus?: boolean;
  /** 알림으로 들어올 때마다 바뀌는 번호. 같은 번호는 한 번만 처리한다. */
  focusSeq?: number;
  /** 같은 공지를 알림으로 다시 읽는 중이면 true. 끝난 뒤에 스크롤한다. */
  focusWait?: boolean;
  focused?: () => void;
  status: 'loading' | 'ready' | 'failed';
  data: Comments;
  busy: boolean;
  load: () => void;
  write: (body: string, parentId?: string) => Promise<boolean>;
  edit: (postId: string, body: string) => Promise<boolean>;
  remove: (postId: string) => Promise<boolean>;
  report: (postId: string) => Promise<boolean>;
  block: (postId: string) => Promise<boolean>;
}

const CARD = 'qe-post grid gap-[8px] rounded-md border border-line bg-surface p-[12px]';
// 16px보다 작으면 iOS가 입력칸을 누를 때 화면을 확대한다.
const AREA = `${SETTINGS_INPUT} !text-[16px] min-h-[88px] w-full resize-y leading-[22px]`;
const ROLE_NOTE = { writer: `${ROLE_LABEL.writer}로 표시됩니다`, operator: `${ROLE_LABEL.operator}으로 표시됩니다` };
const BODY = 'm-0 text-[14px] leading-[21px] text-ink whitespace-pre-wrap [overflow-wrap:anywhere]';

/** 새 댓글, 답글, 고치기가 같은 입력칸을 쓴다. 맨 아래 새 댓글 칸만 닫기 단추가 없다. */
function CommentForm({ model, parentId, post, onDone }: { model: CommentsModel; parentId?: string; post?: Comment; onDone?: () => void }) {
  const [body, setBody] = useState(post?.body ?? '');
  const problem = body.trim() ? validateCommentBody(body) : null;
  const ok = !!body.trim() && !problem;
  const label = post ? (post.parentId ? '답글 수정' : '댓글 수정') : parentId ? '답글' : '댓글';
  const { viewerRole } = model.data;
  const submit = () => {
    if (model.busy || !ok) return;
    const sent = body;
    void (post ? model.edit(post.id, sent) : model.write(sent, parentId)).then((done) => {
      if (!done) return;
      if (onDone) onDone(); else setBody((current) => (current === sent ? '' : current));
    });
  };
  return <form className="grid gap-[8px]" data-qe-editing={post ? '' : undefined} aria-label={post ? label : `${label} 남기기`} onSubmit={(event) => { event.preventDefault(); submit(); }}>
    <fieldset className="contents" disabled={!!post && model.busy}>
      {post ? <p className="m-0 text-[14px] font-semibold text-ink">{label}</p> : null}
      <textarea autoFocus={!!onDone} className={AREA} aria-label={label} maxLength={BODY_MAX} value={body}
        placeholder={viewerRole ? `${label}을 남겨 보세요` : `익명으로 ${label}을 남겨 보세요`} onChange={(event) => setBody(event.target.value)} />
      {problem ? <p className="m-0 text-[13px] text-danger" role="status">{problem}</p> : null}
      {!post && viewerRole ? <p className={NOTE_TEXT}>{ROLE_NOTE[viewerRole]}</p> : null}
      {onDone ? <div className={FORM_ACTIONS}><button type="button" className={`${GHOST_BUTTON} w-full`} onClick={onDone}>{post ? '취소' : '닫기'}</button>
        <button type="submit" className={`${SOLID_BUTTON} w-full`} disabled={model.busy || !ok}>{post ? '수정 완료' : '등록'}</button></div>
        : <button type="submit" className={`${SOLID_BUTTON} w-full`} disabled={model.busy || !ok}>등록</button>}
    </fieldset>
  </form>;
}

function Actions({ model, comment, onEdit }: { model: CommentsModel; comment: Comment; onEdit?: () => void }) {
  const noun = comment.parentId || comment.detached ? '답글' : '댓글';
  // 운영진 자격이 끝나면 운영진 댓글은 지우기만 된다(서버도 거부한다).
  const editable = comment.role !== 'former_writer' && comment.role !== 'former_operator'
    && (comment.role !== 'operator' || model.data.viewerRole === 'operator');
  const blockQuestion = comment.role === 'operator' ? '이 동아리에서 이 운영진을 차단할까요?'
    : comment.role === 'former_operator' ? '이 운영진을 차단할까요?' : '이 공지에서 이 작성자를 차단할까요?';
  const actions = comment.mine ? [
    ...(!comment.hidden && onEdit && editable ? [{ label: '고치기', run: onEdit }] : []),
    { label: '지우기', confirm: { question: `이 ${noun}을 지울까요?`, label: '지우기' }, run: () => model.remove(comment.id) },
  ] : [
    { label: '신고하기', confirm: { question: `이 ${noun}을 신고할까요?`, label: '신고하기' }, run: () => model.report(comment.id) },
    { label: '차단하기', confirm: { question: blockQuestion, label: '차단하기' }, run: () => model.block(comment.id) },
  ];
  return <MoreMenu className="-my-[8px] -mr-[8px] self-start" actions={actions} busy={model.busy} />;
}

function Head({ comment }: { comment: Comment }) {
  return <><span className="text-[14px] font-semibold text-ink">{authorName(comment)}</span>{comment.mine ? <span className={BADGE}>내 글</span> : null}</>;
}

function Reply({ model, reply }: { model: CommentsModel; reply: Comment }) {
  const [editing, setEditing] = useState(false);
  return <li className="grid gap-[4px] rounded-sm bg-sunken px-[12px] py-[8px]">
    <div className="flex min-h-[28px] items-center gap-[6px]"><Head comment={reply} />
      <Actions model={model} comment={reply} onEdit={() => setEditing(true)} /></div>
    {editing ? <CommentForm model={model} post={reply} onDone={() => setEditing(false)} /> : <p className={BODY}>{reply.body}</p>}
    {reply.hidden ? <p className={NOTE_TEXT} role="status">신고가 쌓여 다른 사람에게는 보이지 않습니다</p> : null}
  </li>;
}

function Replies({ model, replies }: { model: CommentsModel; replies: Comment[] }) {
  return <ul className="m-0 grid list-none gap-[6px] p-0" aria-label="답글">{replies.map((reply) => <Reply key={reply.id} model={model} reply={reply} />)}</ul>;
}

const REMOVED_TEXT = { deleted: '지운 댓글입니다', hidden: '숨긴 댓글입니다' };

function CommentItem({ model, comment, replies }: { model: CommentsModel; comment: Comment; replies: Comment[] }) {
  const [replying, setReplying] = useState(false);
  const [editing, setEditing] = useState(false);
  if (comment.removed) return <li className={CARD}><p className={NOTE_TEXT}>{REMOVED_TEXT[comment.removed]}</p><Replies model={model} replies={replies} /></li>;
  return <li className={CARD}>
    <div className="flex min-h-[28px] items-center gap-[6px]"><Head comment={comment} />
      <Actions model={model} comment={comment} onEdit={replying || editing ? undefined : () => setEditing(true)} /></div>
    {editing ? <CommentForm model={model} post={comment} onDone={() => setEditing(false)} /> : <p className={BODY}>{comment.body}</p>}
    {comment.hidden ? <p className={NOTE_TEXT} role="status">신고가 쌓여 다른 사람에게는 보이지 않습니다</p> : null}
    {replies.length ? <Replies model={model} replies={replies} /> : null}
    {replying ? <CommentForm model={model} parentId={comment.id} onDone={() => setReplying(false)} />
      : !comment.hidden && !editing ? <div className="-ml-[8px]"><button type="button" className={TEXT_BUTTON} onClick={() => setReplying(true)}>답글 달기</button></div> : null}
  </li>;
}

/** 공고 상세 맨 아래(첨부 위)의 "댓글" 구역. 목록과 새 댓글 칸이 늘 보인다(입력칸에 저절로 초점을 두지 않는다). */
export function QuestionsSection({ model }: { model: CommentsModel }) {
  const sectionRef = useRef<HTMLElement>(null);
  const focusDone = useRef(0);
  const { comments, hasOperator } = model.data;
  useEffect(() => { model.load(); }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  // 알림으로 들어오면 글이 올 때까지 기다렸다가(불러오기가 끝난 뒤) 그 자리로 한 번만 스크롤한다.
  useEffect(() => {
    const seq = model.focusSeq ?? 1;
    if (!model.focus || focusDone.current === seq || model.focusWait || model.status === 'loading') return;
    focusDone.current = seq;
    model.focused?.();
    requestAnimationFrame(() => sectionRef.current?.scrollIntoView({ block: 'nearest' }));
  }, [model.focus, model.focusSeq, model.status, model.focusWait]);  // eslint-disable-line react-hooks/exhaustive-deps
  if (model.status === 'ready' && !model.data.open) return null;
  const top = comments.filter((c) => !c.parentId && !c.detached);
  const detached = comments.filter((c) => c.detached);
  const repliesOf = (id: string) => comments.filter((c) => c.parentId === id && !c.detached);
  return <section ref={sectionRef} className={`${DETAIL_SECTION} qe`} aria-labelledby="sec-qe">
    <h3 id="sec-qe" className={SECTION_TITLE}>{model.status === 'ready' ? `댓글 ${comments.filter((c) => !c.removed).length}` : '댓글'}</h3>
    <div className="grid gap-[8px]">
      {model.status === 'loading' ? <p className={NOTE_TEXT} role="status">불러오는 중</p> : null}
      {model.status === 'failed' ? <><p className={NOTE_TEXT} role="status">댓글을 불러오지 못했습니다</p><div><button type="button" className={`${GHOST_BUTTON} w-full`} onClick={model.load}>다시 불러오기</button></div></> : null}
      {model.status === 'ready' ? <>
        {top.length ? <ul className="m-0 grid list-none gap-[8px] p-0">{top.map((c) => <CommentItem key={c.id} model={model} comment={c} replies={repliesOf(c.id)} />)}</ul> : null}
        {detached.length ? <div className="grid gap-[6px]">
          <p className={NOTE_TEXT}>원래 댓글을 볼 수 없습니다</p>
          <Replies model={model} replies={detached} />
        </div> : null}
        {hasOperator ? <p className={NOTE_TEXT}>댓글은 로그인한 사람 모두와 앱 관리자가 볼 수 있습니다</p> : null}
        <CommentForm model={model} />
      </> : null}
    </div>
  </section>;
}
