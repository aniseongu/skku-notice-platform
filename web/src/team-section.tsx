import { useEffect, useRef, useState } from 'react';
import { BADGE, COLLAPSE_HEAD, DETAIL_SECTION, FORM_ACTIONS, GHOST_BUTTON, NOTE_TEXT, OPTION_CHIP, SECTION_TITLE, SETTINGS_INPUT, SKELETON_BAR, SOLID_BUTTON, TEXT_BUTTON, TEXT_BUTTON_DANGER } from './cls';
import { useDelayed } from './ui';
import { CAPACITY_CHOICES, DEFAULT_CAPACITY, INTRO_MAX, MESSAGE_MAX, ROLE_MAX, contactHref, validateContact, validateTeamDraft, type TeamApplicant, type TeamDraft, type TeamPost } from './team';

export interface TeamModel {
  /** 팀원 모집 알림으로 들어왔다. 구역을 펼치고 그 자리로 스크롤한다. */
  focus?: boolean;
  /** 알림으로 들어올 때마다 바뀌는 번호. 같은 번호는 한 번만 처리한다. */
  focusSeq?: number;
  /** 같은 공지를 알림으로 다시 읽는 중이면 true. 끝난 뒤에 펼치고 스크롤한다. */
  focusWait?: boolean;
  focused?: () => void;
  status: 'loading' | 'ready' | 'failed';
  posts: TeamPost[];
  busy: boolean;
  /** 공고 마감이 지났으면 새 모집은 못 만든다(신청·승인은 계속). */
  canCreate: boolean;
  load: () => void;
  create: (draft: TeamDraft) => Promise<boolean>;
  apply: (post: TeamPost, message: string) => Promise<boolean>;
  withdraw: (post: TeamPost) => Promise<boolean>;
  setClosed: (post: TeamPost, closed: boolean) => Promise<boolean>;
  remove: (post: TeamPost) => Promise<boolean>;
  applicants: (post: TeamPost) => Promise<TeamApplicant[] | null>;
  /** 연락처를 함께 주면 먼저 저장하고 승인한다. 연락처가 없어 막히면 'contact'를 돌려준다. */
  decide: (post: TeamPost, applicant: TeamApplicant, decision: 'approved' | 'rejected', contact?: string) => Promise<'ok' | 'contact' | 'error'>;
  contact: (post: TeamPost) => Promise<string | null | undefined>;
  report: (post: TeamPost) => Promise<boolean>;
  blockOwner: (post: TeamPost) => Promise<boolean>;
  blockApplicant: (applicant: TeamApplicant) => Promise<boolean>;
}

const CARD = 'team-post grid gap-[8px] rounded-md border border-line bg-surface p-[12px]';
const STATE_LABEL = { open: '모집 중', full: '자리 참', closed: '마감' } as const;
const EMPTY_TEAMS = '모집 중인 팀이 없습니다';

/** 확인 한 단계가 필요한 보조 동작(신고, 차단, 삭제). */
export function Confirm({ label, question, danger = true, onConfirm, disabled, triggerClass = TEXT_BUTTON, detail, detailNote }: { label: string; question: string; danger?: boolean; onConfirm: () => void; disabled?: boolean; triggerClass?: string; detail?: string; detailNote?: string }) {
  const [asking, setAsking] = useState(false);
  // 누른 단추가 사라지며 초점이 문서 처음으로 가지 않게: 물으면 물음 묶음에, 취소하면 처음 단추에 둔다.
  // 묶음에 두므로 Enter를 누르고 있어도 확인까지 가지 않는다.
  const returned = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const group = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    // 물음과 단추가 화면(아래 탭 막대 위) 안에 다 보이게 한다.
    if (asking) { group.current?.focus({ preventScroll: true }); group.current?.scrollIntoView({ block: 'nearest' }); }
    else if (returned.current) { returned.current = false; trigger.current?.focus(); }
  }, [asking]);
  if (!asking) return <button ref={trigger} type="button" className={triggerClass} disabled={disabled} onClick={() => setAsking(true)}>{label}</button>;
  // 무엇을 하는지 적어야 하는 물음(detail): 대상(두 줄까지)·덧붙임(detailNote, 안 자름)과 물음을 위에, 취소·주 단추를 아래에 모아 둔다.
  // 처음 단추 자리에는 글이 와서 두 번 눌러도 바로 실행되지 않는다.
  if (detail !== undefined) return <span ref={group} tabIndex={-1} className="grid w-full scroll-mb-[calc(var(--tabbar-h)+16px+env(safe-area-inset-bottom))] gap-[8px] rounded-sm" role="group" aria-label={label}>
    <span className="grid gap-[2px]"><span className="line-clamp-2 text-[13px] leading-[19px] text-ink-2 [overflow-wrap:anywhere]">{detail}</span>
      {detailNote ? <span className="text-[13px] leading-[19px] text-ink-2 [overflow-wrap:anywhere]">{detailNote}</span> : null}
      <span className="text-[14px] font-medium leading-[20px] text-ink">{question}</span></span>
    <span className="flex justify-end gap-[8px] min-[720px]:justify-start">
      <button type="button" className={GHOST_BUTTON} onClick={() => { returned.current = true; setAsking(false); }}>취소</button>
      {/* 빠르게 두 번 누른 둘째 누름(detail 2)은 받지 않는다. 물음이 보이도록 화면이 밀려 이 단추가 손끝에 올 수 있다. */}
      <button type="button" className={SOLID_BUTTON} disabled={disabled} onClick={(event) => { if (event.detail > 1) return; setAsking(false); onConfirm(); }}>{label}</button>
    </span>
  </span>;
  return <span ref={group} tabIndex={-1} className="inline-flex flex-wrap items-center gap-[2px] rounded-sm" role="group" aria-label={label}>
    <span className="px-[8px] text-[13px] text-ink-2">{question}</span>
    <button type="button" className={danger ? TEXT_BUTTON_DANGER : TEXT_BUTTON} disabled={disabled} onClick={() => { setAsking(false); onConfirm(); }}>{label}</button>
    <button type="button" className={TEXT_BUTTON} onClick={() => { returned.current = true; setAsking(false); }}>취소</button>
  </span>;
}

/** 연락처: http(s) 주소만 링크, 나머지는 글자로만 보인다. */
export function ContactValue({ contact }: { contact: string }) {
  const href = contactHref(contact);
  return href
    ? <a className="contact-link break-all text-accent underline underline-offset-[3px]" href={href} target="_blank" rel="noopener noreferrer nofollow">{contact}</a>
    : <span className="contact-text break-all font-semibold text-ink">{contact}</span>;
}

function ContactReveal({ model, post }: { model: TeamModel; post: TeamPost }) {
  const [value, setValue] = useState<string | null | undefined>(null);
  const [shown, setShown] = useState(false);
  if (shown && value) return <p className="m-0 rounded-sm bg-sunken px-[12px] py-[10px] text-[14px] leading-[21px]" role="status">연락처 <ContactValue contact={value} /></p>;
  return <>
    <button type="button" className={GHOST_BUTTON} disabled={model.busy} onClick={() => { void model.contact(post).then((result) => { setValue(result); setShown(true); }); }}>연락처 보기</button>
    {shown && !value ? <p className={NOTE_TEXT} role="status">연락처를 아직 받지 못했습니다. 모집자가 등록하면 보입니다</p> : null}
  </>;
}

function ApplicantRow({ model, post, applicant, onChanged }: { model: TeamModel; post: TeamPost; applicant: TeamApplicant; onChanged: () => void }) {
  const [asking, setAsking] = useState(false);
  const [contact, setContact] = useState('');
  const problem = asking && contact ? validateContact(contact) : null;
  const decide = async (decision: 'approved' | 'rejected', withContact?: string) => {
    const result = await model.decide(post, applicant, decision, withContact);
    if (result === 'contact') setAsking(true); else if (result === 'ok') { setAsking(false); onChanged(); }
  };
  const pending = applicant.status === 'pending';
  return <li className="grid gap-[6px] border-t border-line py-[8px] first:border-t-0">
    <div className="flex min-h-[44px] flex-wrap items-center gap-x-[8px] gap-y-[2px]">
      <span className="text-[14px] font-semibold text-ink">익명 {applicant.anonNo}</span>
      {applicant.message ? <span className="min-w-0 flex-1 text-[13px] leading-[19px] text-ink-2 [overflow-wrap:anywhere]">{applicant.message}</span> : <span className="flex-1" />}
      {pending ? <span className="flex gap-[6px]">
        <button type="button" className={`${GHOST_BUTTON} !min-h-[44px] !px-[14px]`} disabled={model.busy} onClick={() => { void decide('approved'); }}>승인</button>
        <button type="button" className={`${GHOST_BUTTON} !min-h-[44px] !px-[14px]`} disabled={model.busy} onClick={() => { void decide('rejected'); }}>거절</button>
      </span> : <span className="text-[13px] font-medium text-ink-2">{applicant.status === 'approved' ? '승인함' : '거절함'}</span>}
    </div>
    {asking ? <form className="grid gap-[6px]" onSubmit={(event) => { event.preventDefault(); if (!validateContact(contact)) void decide('approved', contact); }}>
      <label className={NOTE_TEXT} htmlFor={`contact-${applicant.id}`}>승인한 분께만 보입니다. 오픈채팅 링크나 아이디, 이메일을 한 번만 알려 주세요</label>
      <input id={`contact-${applicant.id}`} type="text" autoFocus className={`${SETTINGS_INPUT} w-full`} maxLength={200} value={contact} placeholder="https://open.kakao.com/..." onChange={(event) => setContact(event.target.value)} />
      {problem ? <p className="m-0 text-[13px] text-danger" role="status">{problem}</p> : null}
      <div className={FORM_ACTIONS}><button type="button" className={`${GHOST_BUTTON} w-full`} onClick={() => setAsking(false)}>취소</button>
        <button type="submit" className={`${SOLID_BUTTON} w-full`} disabled={model.busy || !contact.trim() || !!validateContact(contact)}>저장하고 승인</button></div>
    </form> : null}
    <div className="-ml-[8px]"><Confirm label="차단" question="이 신청자를 차단할까요?" disabled={model.busy} onConfirm={() => { void model.blockApplicant(applicant).then((ok) => { if (ok) onChanged(); }); }} /></div>
  </li>;
}

function Applicants({ model, post }: { model: TeamModel; post: TeamPost }) {
  const [items, setItems] = useState<TeamApplicant[] | null | undefined>(undefined);
  const reload = () => { void model.applicants(post).then(setItems); };
  useEffect(reload, [post.id, post.approved]);  // eslint-disable-line react-hooks/exhaustive-deps
  if (items === undefined) return <p className={NOTE_TEXT} role="status">신청자를 불러오는 중</p>;
  if (items === null) return <p className={NOTE_TEXT} role="status">신청자를 불러오지 못했습니다. 다시 열어 주세요</p>;
  if (!items.length) return <p className={NOTE_TEXT}>아직 신청한 사람이 없습니다</p>;
  return <ul className="m-0 list-none p-0" aria-label="신청자">{items.map((item) => <ApplicantRow key={item.id} model={model} post={post} applicant={item} onChanged={reload} />)}</ul>;
}

function PostCard({ model, post }: { model: TeamModel; post: TeamPost }) {
  const [listOpen, setListOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const left = Math.max(post.capacity - post.approved, 0);
  const canApply = !post.mine && post.state === 'open' && (post.myStatus === null || post.myStatus === 'withdrawn');
  const fine = post.state === 'open';
  return <li className={CARD}>
    <div className="flex flex-wrap items-center gap-[8px]">
      <h4 className="m-0 min-w-0 text-[15px] leading-[22px] font-bold text-ink [overflow-wrap:anywhere]">{post.role}</h4>
      <span className={`${BADGE} ${post.state === 'closed' ? '!text-ink-3' : ''}`}>{STATE_LABEL[post.state]}</span>
      {post.mine ? <span className={BADGE}>내 모집</span> : null}
    </div>
    <p className="m-0 text-[14px] leading-[21px] text-ink [overflow-wrap:anywhere]">{post.intro}</p>
    <p className={NOTE_TEXT}>{post.capacity}명 중 {post.approved}명이 모였습니다{fine ? ` · ${left}자리 남았습니다` : ''}</p>
    {post.hidden ? <p className={NOTE_TEXT} role="status">신고가 쌓여 다른 사람에게는 보이지 않습니다</p> : null}

    {canApply ? (noteOpen
      ? <form className="grid gap-[6px]" onSubmit={(event) => { event.preventDefault(); void model.apply(post, note); }}>
        <input type="text" autoFocus className={`${SETTINGS_INPUT} w-full`} aria-label="신청 한 줄" maxLength={MESSAGE_MAX} value={note} placeholder="하고 싶은 말 한 줄 (선택)" onChange={(event) => setNote(event.target.value)} />
        <div className={FORM_ACTIONS}><button type="button" className={`${GHOST_BUTTON} w-full`} onClick={() => setNoteOpen(false)}>취소</button>
          <button type="submit" className={`${SOLID_BUTTON} w-full`} disabled={model.busy}>신청 보내기</button></div>
      </form>
      : <div className="flex flex-wrap items-center gap-[6px]">
        <button type="button" className={SOLID_BUTTON} disabled={model.busy} onClick={() => { void model.apply(post, ''); }}>신청하기</button>
        <button type="button" className={TEXT_BUTTON} onClick={() => setNoteOpen(true)}>한 줄 남기고 신청</button></div>) : null}

    {!post.mine && post.myStatus === 'pending' ? <div className="flex flex-wrap items-center gap-[6px]">
      <span className="text-[14px] font-semibold text-ink">신청했습니다</span><span className={NOTE_TEXT}>승인 대기 중</span>
      <button type="button" className={TEXT_BUTTON} disabled={model.busy} onClick={() => { void model.withdraw(post); }}>신청 취소</button></div> : null}
    {!post.mine && post.myStatus === 'approved' ? <div className="grid gap-[6px]">
      <span className="text-[14px] font-semibold text-ink">승인됐습니다</span><ContactReveal model={model} post={post} />
      <div className="-ml-[8px]"><button type="button" className={TEXT_BUTTON} disabled={model.busy} onClick={() => { void model.withdraw(post); }}>함께하기 취소</button></div></div> : null}
    {!post.mine && post.myStatus === 'rejected' ? <p className={NOTE_TEXT}>이번에는 승인되지 않았습니다</p> : null}
    {!post.mine && !canApply && !post.myStatus && post.state !== 'open' ? <p className={NOTE_TEXT}>{post.state === 'full' ? '자리가 모두 찼습니다' : '모집이 끝났습니다'}</p> : null}

    {post.mine ? <div className="grid gap-[6px]">
      <div className="flex flex-wrap gap-[6px]">
        <button type="button" className={GHOST_BUTTON} aria-expanded={listOpen} onClick={() => setListOpen(!listOpen)}>{listOpen ? '신청자 접기' : '신청자 보기'}</button>
        <button type="button" className={GHOST_BUTTON} disabled={model.busy}
          onClick={() => { void model.setClosed(post, post.state !== 'closed'); }}>{post.state === 'closed' ? '다시 열기' : '모집 마감'}</button>
      </div>
      {listOpen ? <Applicants model={model} post={post} /> : null}
      <div className="-ml-[8px]"><Confirm label="삭제" question="이 모집을 지울까요?" disabled={model.busy} onConfirm={() => { void model.remove(post); }} /></div>
    </div> : <div className="-ml-[8px]">
      {moreOpen ? <span className="inline-flex flex-wrap items-center">
        <Confirm label="신고" question="이 모집을 신고할까요?" disabled={model.busy} onConfirm={() => { void model.report(post); }} />
        <Confirm label="모집자 차단" question="이 모집자를 차단할까요?" disabled={model.busy} onConfirm={() => { void model.blockOwner(post); }} />
        <button type="button" className={TEXT_BUTTON} onClick={() => setMoreOpen(false)}>닫기</button></span>
        : <button type="button" className={TEXT_BUTTON} aria-expanded={false} onClick={() => setMoreOpen(true)}>더 보기</button>}
    </div>}
  </li>;
}

function CreateForm({ model, onDone }: { model: TeamModel; onDone: () => void }) {
  const [role, setRole] = useState('');
  const [capacity, setCapacity] = useState(DEFAULT_CAPACITY);
  const [intro, setIntro] = useState('');
  const draft = { role, capacity, intro };
  const problem = validateTeamDraft(draft);
  return <form className="grid gap-[10px] rounded-md border border-line bg-surface p-[12px]" aria-label="팀원 모집하기"
    onSubmit={(event) => { event.preventDefault(); if (!problem) void model.create(draft).then((ok) => { if (ok) onDone(); }); }}>
    <label className="grid gap-[4px] text-[13px] font-medium text-ink-2">역할
      <input type="text" autoFocus className={`${SETTINGS_INPUT} w-full`} maxLength={ROLE_MAX} value={role} placeholder="예: 백엔드 개발" onChange={(event) => setRole(event.target.value)} /></label>
    <div className="grid gap-[4px]"><span id="team-capacity" className="text-[13px] font-medium text-ink-2">함께할 사람 수</span>
      <div role="radiogroup" aria-labelledby="team-capacity" className="grid grid-cols-5 gap-[6px]">
        {CAPACITY_CHOICES.map((n) => <button type="button" role="radio" key={n} className={OPTION_CHIP} aria-checked={capacity === n} onClick={() => setCapacity(n)}>{n}명</button>)}</div></div>
    <label className="grid gap-[4px] text-[13px] font-medium text-ink-2">한 줄 소개
      <input type="text" className={`${SETTINGS_INPUT} w-full`} maxLength={INTRO_MAX} value={intro} placeholder="어떤 팀을 만들고 싶은지 적어 주세요" onChange={(event) => setIntro(event.target.value)} /></label>
    <p className={NOTE_TEXT}>모집은 공고 마감까지 열려 있습니다. 연락처는 승인할 때 한 번만 묻습니다</p>
    {problem && (role || intro) ? <p className="m-0 text-[13px] text-ink-3" role="status">{problem}</p> : null}
    <div className={FORM_ACTIONS}><button type="button" className={`${GHOST_BUTTON} w-full`} onClick={onDone}>취소</button>
      <button type="submit" className={`${SOLID_BUTTON} w-full`} disabled={model.busy || !!problem}>모집 올리기</button></div>
  </form>;
}

/** 팀을 기다리는 자리. 빈 상태(안내 한 줄 19px + 단추 44px)와 같은 높이의 정지 막대라 도착해도 아래 글이 밀리지 않는다. 낭독용 상태 글은 처음부터 있다. */
function TeamLoading({ canCreate }: { canCreate: boolean }) {
  const shown = useDelayed();
  return <div className="contents" role="status"><span className="visually-hidden">팀을 불러오는 중</span>
    <span className={`flex h-[19px] items-center ${shown ? '' : 'invisible'}`} aria-hidden="true"><span className={`${SKELETON_BAR} w-[56%]`}></span></span>
    {canCreate ? <span className={`block h-[44px] w-full rounded-md border border-line bg-sunken ${shown ? '' : 'invisible'}`} aria-hidden="true"></span> : null}</div>;
}

/** 공고 상세 안의 "팀원 모집" 구역. 접어 두고 개수만 보인다. 내 모집·신청이 있으면 처음부터 펼친다. */
export function TeamSection({ model }: { model: TeamModel }) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const autoOpened = useRef(false);
  const sectionRef = useRef<HTMLElement>(null);
  const focusDone = useRef(0);
  useEffect(() => { model.load(); }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  // 알림으로 들어오면 구역을 펼치고 불러오기가 끝난 뒤 그 자리로 한 번만 스크롤한다(사용자가 접은 뒤 온 알림에도 다시 펼친다).
  useEffect(() => {
    const seq = model.focusSeq ?? 1;
    if (!model.focus || focusDone.current === seq || model.focusWait || model.status === 'loading') return;
    focusDone.current = seq;
    setOpen(true);
    model.focused?.();
    requestAnimationFrame(() => sectionRef.current?.scrollIntoView({ block: 'nearest' }));
  }, [model.focus, model.focusSeq, model.status, model.focusWait]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!autoOpened.current && model.status === 'ready') { autoOpened.current = true; if (model.posts.some((post) => post.mine || post.myStatus)) setOpen(true); }
  }, [model.status, model.posts]);
  const live = model.posts.filter((post) => post.state === 'open').length;
  const summary = model.status === 'loading' ? '' : model.status === 'failed' ? '불러오지 못했습니다' : live ? `모집 중 ${live}팀` : EMPTY_TEAMS;
  return <section ref={sectionRef} className={`${DETAIL_SECTION} team`} aria-labelledby="sec-team">
    <h3 className={`${SECTION_TITLE} !mb-0`}>
      <button type="button" className={COLLAPSE_HEAD} aria-expanded={open} aria-controls="team-body" onClick={() => setOpen(!open)}>
        <span id="sec-team" className="shrink-0 text-ink-2">팀원 모집</span><span className="flex items-center gap-[8px] text-right font-medium">{open ? null : summary}
          <svg className={`size-[20px] flex-none fill-none stroke-current [stroke-width:2] [stroke-linecap:round] [stroke-linejoin:round] ${open ? 'rotate-180' : ''}`} viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg></span></button></h3>
    <div id="team-body" hidden={!open} className="mt-[6px] grid gap-[8px]">
      {open ? <>
        {model.status === 'loading' ? <TeamLoading canCreate={model.canCreate} /> : null}
        {model.status === 'failed' ? <>
          <p className={NOTE_TEXT} role="status">팀 목록을 불러오지 못했습니다</p>
          <button type="button" className={`${GHOST_BUTTON} w-full`} onClick={model.load}>다시 불러오기</button>
        </> : null}
        {model.status === 'ready' ? <>
          {model.posts.length ? <ul className="m-0 grid list-none gap-[8px] p-0">{model.posts.map((post) => <PostCard key={post.id} model={model} post={post} />)}</ul>
            : !creating ? <p className={NOTE_TEXT}>{model.canCreate ? EMPTY_TEAMS : '공고가 마감돼 새 팀을 모집할 수 없습니다'}</p> : null}
          {model.posts.length ? <p className={NOTE_TEXT}>팀 참가는 학교 실적으로 인정되지 않습니다</p> : null}
          {creating ? <CreateForm model={model} onDone={() => setCreating(false)} />
            : model.canCreate ? <button type="button" className={`${GHOST_BUTTON} w-full`} onClick={() => setCreating(true)}>팀원 모집하기</button> : null}
        </> : null}
      </> : null}
    </div>
  </section>;
}
