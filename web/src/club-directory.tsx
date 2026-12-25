import { useEffect, useState, useRef } from 'react';
import { EMPTY_CLUB_FORM, officialInput, validateClubForm, type ClubForm, type ClubFormErrors } from './club-apply';
import { CLUB_ERROR, CLUB_LABEL, ClubPostFields } from './club-post-fields';
import { photoFailureText, useClubPhotos } from './club-story-fields';
import { MESSAGE_MAX, clubOpError, STATUS_CLASS, STATUS_LABEL, clubLinks, clubMeta, clubSummary, matchClub, groupClubs, safeClubLink, LINK_LABEL, type ClubOpen, type ClubRow, type ClubStatus } from './club-directory-model';
import type { AppController } from './app-controller';
import { FORM_ACTIONS, GHOST_BUTTON, NOTE_TEXT, SEARCH_BOX, SECTION_TITLE, SETTINGS_INPUT, SKELETON_BAR, SOLID_BUTTON, STATUS_META, SWITCH, SWITCH_ONLY, TEXT_BUTTON } from './cls';
import { Empty } from './empty';
import { Icon } from './notice-layout';
import { OverlaySheet } from './overlay-sheet';
import { SwitchRow, useDelayed } from './ui';

const AREA = 'min-h-[88px] w-full resize-y leading-[22px]';
const RANK: Record<ClubStatus, number> = { closing_soon: 3, open: 2, upcoming: 1, closed: 0 };
const bestOpen = (list: readonly ClubOpen[] | undefined): ClubOpen | null => list?.length ? [...list].sort((a, b) => RANK[b.status] - RANK[a.status])[0] : null;

const MINE = 'mine';
/** 묶음 제목 한 줄: 이름과 수 ··· 꺾쇠. 펼친 묶음은 제목이 상단 막대 아래에 붙어 있어 어디서든 접는다. */
const GROUP_HEAD = '[@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[56px] w-full cursor-pointer items-center justify-between gap-[12px] border-0 bg-transparent px-0 text-left text-[15px] font-semibold text-ink';
const GROUP_STICKY = 'sticky top-[calc(var(--wco-h)+65px+env(safe-area-inset-top))] z-[1] bg-bg min-[720px]:top-[var(--head-h)] min-[720px]:bg-surface';

/** 동아리 고르기(설정 › 동아리·학회). 검색하거나 묶음을 펼쳐 고르고, 줄 오른쪽 스위치로 새 모집 글 알림을 켠다. */
export function ClubDirectory({ app }: { app: AppController }) {
  const dir = app.clubDir;
  // 검색 글자는 화면에 먼저 반영한다. 앱 상태를 거쳐 돌아오기를 기다리면 한글 조합이 끊긴다.
  const [query, setQuery] = useState(dir.query);
  const ready = app.listReady();
  useEffect(() => { if (ready) void app.loadClubDirectory(); }, [app.authUserId, ready]);
  // "알림 받는 동아리"에 보일 줄은 화면에 들어올 때와 다시 펼칠 때만 정한다. 아래에서 켜고 끌 때 목록이 밀리거나 줄이 사라지지 않는다.
  const [pinned, setPinned] = useState<{ owner: string | null; ids: ReadonlySet<number> } | null>(null);
  if (dir.status === 'ready' && pinned?.owner !== app.authUserId) setPinned({ owner: app.authUserId, ids: dir.follows });
  const mine = dir.clubs.filter((row) => pinned?.owner === app.authUserId && pinned.ids.has(row.id));
  const count = dir.clubs.filter((row) => dir.follows.has(row.id)).length;
  const searching = !!query.trim();
  const rows = searching ? dir.clubs.filter((row) => matchClub(row, query)) : dir.clubs;
  const toggle = (id: string, next: boolean, section: HTMLElement | null) => {
    if (id === MINE && next && count) setPinned({ owner: app.authUserId, ids: dir.follows });
    app.setClubDirGroup(id, next);
    // 붙어 있는 제목으로 긴 묶음을 접으면 보던 자리가 사라진다. 접은 묶음이 화면에 남게 옮긴다.
    if (!next) requestAnimationFrame(() => section?.scrollIntoView({ block: 'nearest' }));
  };
  const group = (id: string, label: string, list: ClubRow[], total: number, openByDefault: boolean, grouped: boolean) => {
    const open = searching || (dir.groups[id] ?? openByDefault);
    const title = <span>{label} <span className="font-normal text-ink-3">{total}</span></span>;
    return <section key={id} className="club-group scroll-mt-[calc(var(--head-h)+8px)] border-b border-line">
      <h2 className={`m-0 ${open && !searching ? GROUP_STICKY : ''}`}>
        {searching ? <span className="flex min-h-[44px] items-center text-[15px] font-semibold">{title}</span>
          : <button type="button" className={GROUP_HEAD} aria-expanded={open} aria-controls={`club-group-${id}`} onClick={(event) => toggle(id, !open, event.currentTarget.closest('section'))}>
            {title}
            <svg className={`size-[20px] flex-none fill-none stroke-current text-ink-3 [stroke-width:1.8] [stroke-linecap:round] [stroke-linejoin:round] transition-transform duration-150 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
          </button>}
      </h2>
      <ul id={`club-group-${id}`} className="m-0 list-none border-t border-line p-0" aria-label={label} hidden={!open}>
        {open ? list.map((row) => <ClubItem key={row.id} app={app} row={row} grouped={grouped} />) : null}
      </ul>
    </section>;
  };
  return <div className="club-directory min-w-0">
    <div className="mx-[var(--gutter)] mt-[12px] mb-[8px] min-[720px]:mx-[24px]">
      <label className={SEARCH_BOX}><Icon name="search" />
        <input type="search" placeholder="이름이나 학과로 찾기" aria-label="동아리 검색" autoComplete="off" value={query}
          onChange={(event) => { setQuery(event.currentTarget.value); app.setClubDirQuery(event.currentTarget.value); }} /></label>
    </div>
    {dir.status === 'error' ? <Empty title="동아리를 불러오지 못했어요" body="잠시 뒤 다시 시도해 주세요" action="다시 불러오기" onAction={() => { void app.loadClubDirectory(true); }} />
      : dir.status !== 'ready' && !dir.clubs.length ? <Loading />
      : !dir.clubs.length ? <Empty title="아직 동아리가 없어요" body="동아리가 등록되면 여기에 보여요" />
      : !rows.length ? <Empty title={`'${query.trim()}'에 맞는 동아리가 없어요`} body="다른 단어로 찾아보세요" />
      : <div className="mx-[var(--gutter)] pb-[24px] min-[720px]:mx-[24px]">
        {!searching && mine.length ? group(MINE, '알림 받는 동아리', mine, count, true, false) : null}
        {groupClubs(rows).map((item) => group(item.id, item.label, item.rows, item.rows.length, false, true))}
      </div>}
  </div>;
}

function Loading() {
  const shown = useDelayed();
  return shown ? <div className="mx-[var(--gutter)] grid gap-[16px] pt-[16px] min-[720px]:mx-[24px]" role="status" aria-label="동아리를 불러오는 중">
    <span className={`${SKELETON_BAR} w-[50%]`} /><span className={`${SKELETON_BAR} w-[70%]`} /><span className={`${SKELETON_BAR} w-[40%]`} />
  </div> : null;
}

/** `grouped`: 분류 묶음 안의 줄은 묶음 제목이 말한 분류·캠퍼스를 다시 적지 않는다. */
function ClubItem({ app, row, grouped }: { app: AppController; row: ClubRow; grouped: boolean }) {
  const dir = app.clubDir;
  const on = dir.follows.has(row.id), busy = dir.followBusy.has(row.id);
  const open = bestOpen(dir.open.get(row.id));
  const detail = [grouped ? null : clubMeta(row), row.org, clubSummary(row)].filter(Boolean).join(' · ');
  return <li className="flex min-h-[64px] w-full min-w-0 items-center gap-[4px] border-b border-line last:border-b-0">
    <button type="button" className="[@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[64px] min-w-0 flex-1 cursor-pointer flex-col justify-center gap-[2px] rounded-sm border-0 bg-transparent py-[8px] pr-[8px] pl-0 text-left text-ink" onClick={() => app.openClubDetail(row.id)}>
      <span className="flex min-w-0 items-center gap-[8px]">
        <span className="line-clamp-2 min-w-0 text-[15px] font-medium break-keep [overflow-wrap:anywhere]">{row.name}</span>
        {open ? <span className={`${STATUS_META} ${STATUS_CLASS[open.status]}`}>{STATUS_LABEL[open.status]}</span> : null}
      </span>
      {detail ? <span className="truncate text-[13px] leading-[18px] text-ink-2">{detail}</span> : null}
    </button>
    <button type="button" role="switch" className={SWITCH_ONLY} aria-checked={on} aria-label={`${row.name} 알림 받기`} disabled={busy} onClick={() => { void app.toggleClubFollow(row.id, !on); }}>
      <span className={SWITCH} aria-hidden="true" />
    </button>
  </li>;
}

/** 동아리 상세 창. 관심·모집 글·공식 링크, 운영진 신청(일반)과 운영진 도구(운영진). */
export function ClubDetailSheet({ app }: { app: AppController }) {
  const dir = app.clubDir;
  const row = dir.clubs.find((item) => item.id === dir.detailId);
  if (!row) return null;
  const links = clubLinks(row), summary = clubSummary(row), open = dir.open.get(row.id) ?? [];
  const on = dir.follows.has(row.id), operatorId = (row.ids ?? [row.id]).find((id) => dir.opClubs.has(id));
  return <OverlaySheet title={row.name} onClose={() => app.closeClubDetail()}>
    <p className={`${NOTE_TEXT} mt-[4px]`}>{clubMeta(row)}{row.org ? ` · ${row.org}` : ''}</p>
    {summary ? <p className="mt-[12px] mb-0 text-[15px] leading-[23px] break-keep">{summary}</p> : null}
    {links.length ? <div className="mt-[12px] flex flex-wrap gap-[8px]" aria-label="공식 채널">
      {links.map((link) => <a key={link.href} className={GHOST_BUTTON} href={link.href} target="_blank" rel="noopener noreferrer nofollow">{link.label}</a>)}
    </div> : null}
    <div className="mt-[12px] rounded-md border border-line px-[16px]">
      <SwitchRow checked={on} disabled={dir.followBusy.has(row.id)} onChange={(next) => { void app.toggleClubFollow(row.id, next); }} label="새 모집 글 알림 받기" />
    </div>
    {open.length ? <section className="mt-[20px]" aria-labelledby="club-open-title">
      <h3 id="club-open-title" className={SECTION_TITLE}>모집 글</h3>
      <ul className="m-0 grid list-none gap-[4px] p-0">{open.map((item) => {
        const notice = app.notices.find((n) => n.id === item.noticeId);
        return <li key={item.noticeId}><button type="button" className="[@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-[8px] rounded-sm border-0 bg-transparent px-[8px] text-left text-[15px] text-ink" onClick={() => app.openClubNotice(item.noticeId)}>
          <span className="min-w-0 truncate">{notice?.title ?? '모집 글'}</span><span className={`${STATUS_META} ${STATUS_CLASS[item.status]}`}>{STATUS_LABEL[item.status]}</span>
        </button></li>;
      })}</ul>
    </section> : null}
    {operatorId != null ? <OperatorTools app={app} row={{ ...row, id: operatorId }} /> : <OperatorRequest app={app} row={row} />}
    <div className="mt-[20px] grid"><button type="button" className={GHOST_BUTTON} onClick={() => app.closeClubDetail()}>닫기</button></div>
  </OverlaySheet>;
}

const REQUEST_TEXT: Record<string, string> = { pending: '확인 중이에요', approved: '운영진으로 등록됐어요', rejected: '이번에는 승인하지 못했어요' };

/** 일반 사용자: "이 동아리 운영진이에요" → 한 줄 메시지 → 신청. 신청한 뒤에는 상태와 거절 이유를 보여 준다. */
function OperatorRequest({ app, row }: { app: AppController; row: ClubRow }) {
  const mine = app.clubDir.requests.filter((item) => item.club_id != null && (row.ids ?? [row.id]).includes(item.club_id)).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const [openForm, setOpenForm] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (busy) return;
    if (!message.trim()) { setError('운영진이라는 걸 알 수 있게 한 줄 적어 주세요'); return; }
    setBusy(true); setError('');
    const result = await app.requestClubOperator(row.id, null, message);
    setBusy(false);
    if (result.ok) setOpenForm(false); else setError(result.message);
  };
  if (mine && mine.status === 'pending') return <p className={`${NOTE_TEXT} mt-[16px]`} role="status">신청했어요 · {REQUEST_TEXT.pending}</p>;
  return <div className="mt-[12px]">
    {mine ? <p className={`${NOTE_TEXT} mb-[4px]`} role="status">{REQUEST_TEXT[mine.status] ?? mine.status}{mine.status === 'rejected' && mine.reject_reason ? ` · ${mine.reject_reason}` : ''}</p> : null}
    {openForm ? <form className="grid gap-[12px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label className={CLUB_LABEL}>운영진 확인 메시지
        <textarea className={`${SETTINGS_INPUT} ${AREA}`} rows={3} maxLength={MESSAGE_MAX} value={message} placeholder="예: 이번 학기 회장이에요" onChange={(event) => { setMessage(event.currentTarget.value); setError(''); }} />
      </label>
      {error ? <p role="alert" className={CLUB_ERROR}>{error}</p> : null}
      <div className={FORM_ACTIONS}>
        <button type="button" className={GHOST_BUTTON} onClick={() => setOpenForm(false)}>닫기</button>
        <button type="submit" className={SOLID_BUTTON} disabled={busy} aria-busy={busy}>신청하기</button>
      </div>
    </form> : <button type="button" className={`${TEXT_BUTTON} -ml-[8px]`} onClick={() => setOpenForm(true)}>이 동아리 운영진이에요</button>}
  </div>;
}

type Panel = 'profile' | 'post' | null;

/** 운영진 도구: 소개·링크 고치기, 공식 공고 올리기(지난 공고 불러오기), 올린 뒤 알림 받을 인원. */
function OperatorTools({ app, row }: { app: AppController; row: ClubRow }) {
  const [panel, setPanel] = useState<Panel>(null);
  return <section className="mt-[20px] border-t border-line pt-[16px]" aria-labelledby="club-op-title">
    <h3 id="club-op-title" className={SECTION_TITLE}>운영진</h3>
    {panel === 'profile' ? <ProfileForm app={app} row={row} onDone={() => setPanel(null)} />
      : panel === 'post' ? <PostForm app={app} row={row} onDone={() => setPanel(null)} />
      : <div className="flex flex-wrap gap-[8px]">
        <button type="button" className={GHOST_BUTTON} onClick={() => setPanel('post')}>공식 공고 올리기</button>
        <button type="button" className={GHOST_BUTTON} onClick={() => setPanel('profile')}>소개·링크 고치기</button>
      </div>}
  </section>;
}

const LINK_TYPES = ['instagram', 'linktree', 'homepage', 'blog'] as const;

function ProfileForm({ app, row, onDone }: { app: AppController; row: ClubRow; onDone: () => void }) {
  const current = clubLinks(row);
  const [summary, setSummary] = useState(clubSummary(row));
  const [urls, setUrls] = useState<Record<string, string>>(() => Object.fromEntries(LINK_TYPES.map((type) => [type, current.find((link) => link.type === type)?.href ?? ''])));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    const next: Record<string, string> = {};
    if (summary.trim().length > 200) next.summary = '소개는 200자까지 쓸 수 있어요';
    for (const type of LINK_TYPES) if (urls[type].trim() && !safeClubLink(type, urls[type].trim())) next[type] = `${LINK_LABEL[type]} 주소를 다시 확인해 주세요`;
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      await app.clubApi.updateProfile(row.id, summary.trim(), LINK_TYPES.filter((type) => urls[type].trim()).map((type) => ({ type, url: urls[type].trim() })));
      await app.loadClubDirectory(true);
      app.showToast('저장했어요');
      onDone();
    } catch (error) { setErrors({ form: clubOpError(error as { message?: string }) }); } finally { setBusy(false); }
  };
  return <form className="grid gap-[12px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <label className={CLUB_LABEL}>동아리 소개
      <textarea className={`${SETTINGS_INPUT} ${AREA}`} rows={3} maxLength={200} value={summary} onChange={(event) => setSummary(event.currentTarget.value)} />
      {errors.summary ? <span role="alert" className={CLUB_ERROR}>{errors.summary}</span> : null}
    </label>
    {LINK_TYPES.map((type) => <label key={type} className={CLUB_LABEL}>{LINK_LABEL[type]}
      <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} autoComplete="off" value={urls[type]} onChange={(event) => setUrls({ ...urls, [type]: event.currentTarget.value })} aria-invalid={errors[type] ? true : undefined} />
      {errors[type] ? <span role="alert" className={CLUB_ERROR}>{errors[type]}</span> : null}
    </label>)}
    {errors.form ? <p role="alert" className={CLUB_ERROR}>{errors.form}</p> : null}
    <div className={FORM_ACTIONS}>
      <button type="button" className={GHOST_BUTTON} onClick={onDone}>취소</button>
      <button type="submit" className={SOLID_BUTTON} disabled={busy} aria-busy={busy}>저장하기</button>
    </div>
  </form>;
}

function PostForm({ app, row, onDone }: { app: AppController; row: ClubRow; onDone: () => void }) {
  const [form, setForm] = useState<ClubForm>({ ...EMPTY_CLUB_FORM, name: row.name });
  const store = useClubPhotos();
  const [posted, setPosted] = useState('');
  const [errors, setErrors] = useState<ClubFormErrors>({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const [followers, setFollowers] = useState<number | null>(null);
  const [waiting, setWaiting] = useState(false);
  const set = <K extends keyof ClubForm>(key: K, value: ClubForm[K]) => { setForm((cur) => ({ ...cur, [key]: value })); setErrors({}); setServerError(''); };
  const loadLast = async () => {
    const last = await app.loadLastClubPost(row.id);
    if (last) { setForm((cur) => ({ ...cur, ...last })); setErrors({}); setServerError(''); }
  };
  const showFollowers = async () => { setFollowers(await app.clubApi.followerCount(row.id).catch(() => 0)); };
  const finish = () => { unannounced.current = false; void app.refresh(); void app.loadClubDirectory(true); };
  // 올리는 동안 창을 닫아도 글이 올라갔으면 알리고 목록을 다시 받는다(계정이 바뀌었으면 말하지 않는다).
  const open = useRef(true);
  const unannounced = useRef(false);
  const account = useRef(app.authUserId);
  const announce = () => {
    if (!unannounced.current || app.authUserId !== account.current) return;
    app.showToast(store.left() ? '글은 올렸어요. 사진은 다 올라가지 않았어요' : '올렸어요');
    finish();
  };
  const announceOnClose = useRef(announce);
  announceOnClose.current = announce;
  useEffect(() => { open.current = true; return () => { open.current = false; announceOnClose.current(); }; }, []);
  const sendPhotos = async (noticeId: string) => {
    setBusy(true);
    const all = await store.send(noticeId, (id, photos, alive) => app.uploadClubPhotos(id, photos, alive));
    if (all === null) return;
    if (all) { finish(); if (noticeId.startsWith('review/')) setWaiting(true); else await showFollowers(); }
    setBusy(false);
  };
  const submit = async () => {
    if (busy || store.preparing) return;
    if (posted) { await sendPhotos(posted); return; }
    const found = validateClubForm(form, Date.now(), store.photos.length > 0);
    delete found.name;
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    try {
      const noticeId = await app.clubApi.postOfficial(row.id, officialInput(form));
      unannounced.current = true;
      if (!open.current) { announceOnClose.current(); return; }
      if (store.photos.length) { setPosted(noticeId); await sendPhotos(noticeId); return; }
      finish();
      // 표시 검사에 걸리면 확인 뒤에 올라간다. 아직 알림은 나가지 않는다.
      if (noticeId.startsWith('review/')) { setWaiting(true); return; }
      await showFollowers();
    } catch (error) { setServerError(clubOpError(error as { message?: string })); } finally { setBusy(false); }
  };
  if (waiting) return <div className="grid gap-[12px]">
    <p className="m-0 text-[15px] leading-[23px]" role="status">올렸어요. 확인한 뒤에 보여요</p>
    <button type="button" className={GHOST_BUTTON} onClick={onDone}>확인</button>
  </div>;
  if (followers !== null) return <div className="grid gap-[12px]">
    <p className="m-0 text-[15px] leading-[23px]" role="status">올렸어요. 관심 등록한 {followers}명에게 알림이 가요</p>
    <button type="button" className={GHOST_BUTTON} onClick={onDone}>확인</button>
  </div>;
  return <form lang="ko" className="grid gap-[16px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <ClubPostFields form={form} set={set} errors={errors} store={store} posted={!!posted} onLoadLast={() => { void loadLast(); }} />
    {store.result ? <p role="alert" className={CLUB_ERROR}>{photoFailureText(store)}</p> : null}
    {serverError ? <p role="alert" className={CLUB_ERROR}>{serverError}</p> : null}
    <div className={FORM_ACTIONS}>
      <button type="button" className={GHOST_BUTTON} onClick={onDone}>{posted ? '닫기' : '취소'}</button>
      {posted && store.result && !store.result.retry ? null : <button type="submit" className={SOLID_BUTTON} disabled={busy || store.preparing} aria-busy={busy}>{posted && !busy ? '사진 다시 올리기' : '올리기'}</button>}
    </div>
  </form>;
}

