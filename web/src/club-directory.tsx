import { useEffect, useState, useRef } from 'react';
import { deadlineIso, safeApplyUrl, safeInstagramUrl } from './club-apply';
import { ClubStoryFields, photoFailureText, useClubPhotos } from './club-story-fields';
import { MESSAGE_MAX, clubOpError, STATUS_CLASS, STATUS_LABEL, clubLinks, clubMeta, clubSummary, matchClub, safeClubLink, CLUB_FILTERS, LINK_LABEL, type ClubOpen, type ClubRow, type ClubStatus } from './club-directory-model';
import type { AppController } from './app-controller';
import { FORM_ACTIONS, GHOST_BUTTON, NOTE_TEXT, SEARCH_BOX, SECTION_TITLE, SETTINGS_INPUT, SOLID_BUTTON, STATUS_META, SWITCH, SWITCH_ONLY, TEXT_BUTTON } from './cls';
import { Empty } from './empty';
import { MenuSelect } from './menu-select';
import { Icon } from './notice-layout';
import { OverlaySheet } from './overlay-sheet';
import { SegmentedChoice } from './segmented-choice';
import { SwitchRow } from './ui';

const LABEL = 'grid gap-[4px] text-[13px] font-medium text-ink-2';
const ERROR = 'm-0 text-[13px] leading-[19px] text-danger';
const AREA = 'min-h-[88px] w-full resize-y leading-[22px]';
const RANK: Record<ClubStatus, number> = { closing_soon: 3, open: 2, upcoming: 1, closed: 0 };
const bestOpen = (list: readonly ClubOpen[] | undefined): ClubOpen | null => list?.length ? [...list].sort((a, b) => RANK[b.status] - RANK[a.status])[0] : null;

/** 동아리 찾기(설정 › 관심 동아리). 검색과 분류로 고르고, 줄 오른쪽은 관심 스위치다. */
export function ClubDirectory({ app }: { app: AppController }) {
  const dir = app.clubDir;
  // 검색 글자는 화면에 먼저 반영한다. 앱 상태를 거쳐 돌아오기를 기다리면 한글 조합이 끊긴다.
  const [query, setQuery] = useState(dir.query);
  const ready = app.listReady();
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { if (ready) void app.loadClubDirectory(); }, [app.authUserId, ready]);
  const rows = dir.clubs.filter((row) => matchClub(row, query, dir.kind));
  return <div className="club-directory min-w-0">
    <div className="mx-[var(--gutter)] mt-[12px] mb-[8px] grid grid-cols-[minmax(0,1fr)] gap-[8px] min-[720px]:mx-[24px]">
      <label className={SEARCH_BOX}><Icon name="search" />
        <input type="search" placeholder="동아리 찾기" aria-label="동아리 검색" autoComplete="off" value={query}
          onChange={(event) => { setQuery(event.currentTarget.value); app.setClubDirQuery(event.currentTarget.value); }} /></label>
      <div className="min-[720px]:hidden">
        <MenuSelect label="분류" toolbar options={CLUB_FILTERS.map(([id, text]) => ({ id, label: id === 'all' ? '모든 분류' : text }))} value={dir.kind} open={menuOpen} setOpen={setMenuOpen} onPick={(kind) => app.setClubDirKind(kind)} />
      </div>
      <div className="max-[719px]:hidden">
        <SegmentedChoice label="동아리 분류" options={CLUB_FILTERS} value={dir.kind} onPick={(kind) => app.setClubDirKind(kind)} grid columns={5} touchHeight noWrap />
      </div>
      <p className={`${NOTE_TEXT} m-0`}>켠 동아리의 운영진·블로그 글을 알려줘요</p>
    </div>
    {dir.status === 'loading' || dir.status === 'idle' ? null
      : dir.status === 'error' ? <Empty title="동아리를 불러오지 못했어요" body="잠시 뒤 다시 시도해 주세요" action="다시 불러오기" onAction={() => { void app.loadClubDirectory(true); }} />
      : rows.length === 0 ? <Empty title={query.trim() ? `'${query.trim()}'에 맞는 동아리가 없어요` : '이 분류에 동아리가 없어요'} body="다른 단어나 분류로 찾아보세요" />
      : <ul className="m-0 mx-[var(--gutter)] list-none border-t border-line p-0 pb-[24px] min-[720px]:mx-[24px]" aria-label="동아리 목록">
        {rows.map((row) => <ClubItem key={row.id} app={app} row={row} />)}
      </ul>}
  </div>;
}

function ClubItem({ app, row }: { app: AppController; row: ClubRow }) {
  const dir = app.clubDir;
  const on = dir.follows.has(row.id), busy = dir.followBusy.has(row.id);
  const open = bestOpen(dir.open.get(row.id)), summary = clubSummary(row);
  return <li className="flex min-h-[64px] w-full min-w-0 items-center gap-[4px] border-b border-line last:border-b-0">
    <button type="button" className="[@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[64px] min-w-0 flex-1 cursor-pointer flex-col justify-center gap-[2px] rounded-sm border-0 bg-transparent py-[8px] pr-[8px] pl-0 text-left text-ink" onClick={() => app.openClubDetail(row.id)}>
      <span className="flex min-w-0 items-center gap-[8px]">
        <span className="min-w-0 truncate text-[15px] font-medium">{row.name}</span>
        {open ? <span className={`${STATUS_META} ${STATUS_CLASS[open.status]}`}>{STATUS_LABEL[open.status]}</span> : null}
      </span>
      <span className="truncate text-[13px] leading-[18px] text-ink-3">{clubMeta(row)}</span>
      {summary ? <span className="line-clamp-2 text-[13px] leading-[18px] break-keep text-ink-2 min-[720px]:line-clamp-1">{summary}</span> : null}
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
      <SwitchRow checked={on} disabled={dir.followBusy.has(row.id)} onChange={(next) => { void app.toggleClubFollow(row.id, next); }} label="새 모집 글 알림 받기" description="이 동아리의 운영진·블로그 글을 알려줘요" />
    </div>
    <section className="mt-[20px]" aria-labelledby="club-open-title">
      <h3 id="club-open-title" className={SECTION_TITLE}>모집 글</h3>
      {open.length ? <ul className="m-0 grid list-none gap-[4px] p-0">{open.map((item) => {
        const notice = app.notices.find((n) => n.id === item.noticeId);
        return <li key={item.noticeId}><button type="button" className="[@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-[8px] rounded-sm border-0 bg-transparent px-[8px] text-left text-[15px] text-ink" onClick={() => app.openClubNotice(item.noticeId)}>
          <span className="min-w-0 truncate">{notice?.title ?? '모집 글'}</span><span className={`${STATUS_META} ${STATUS_CLASS[item.status]}`}>{STATUS_LABEL[item.status]}</span>
        </button></li>;
      })}</ul> : <p className={NOTE_TEXT}>지금 모집 중인 글이 없어요</p>}
    </section>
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
      <label className={LABEL}>운영진 확인 메시지
        <textarea className={`${SETTINGS_INPUT} ${AREA}`} rows={3} maxLength={MESSAGE_MAX} value={message} placeholder="예: 이번 학기 회장이에요" onChange={(event) => { setMessage(event.currentTarget.value); setError(''); }} />
      </label>
      {error ? <p role="alert" className={ERROR}>{error}</p> : null}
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
    <label className={LABEL}>동아리 소개
      <textarea className={`${SETTINGS_INPUT} ${AREA}`} rows={3} maxLength={200} value={summary} onChange={(event) => setSummary(event.currentTarget.value)} />
      {errors.summary ? <span role="alert" className={ERROR}>{errors.summary}</span> : null}
    </label>
    {LINK_TYPES.map((type) => <label key={type} className={LABEL}>{LINK_LABEL[type]}
      <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} autoComplete="off" value={urls[type]} onChange={(event) => setUrls({ ...urls, [type]: event.currentTarget.value })} aria-invalid={errors[type] ? true : undefined} />
      {errors[type] ? <span role="alert" className={ERROR}>{errors[type]}</span> : null}
    </label>)}
    {errors.form ? <p role="alert" className={ERROR}>{errors.form}</p> : null}
    <div className={FORM_ACTIONS}>
      <button type="button" className={GHOST_BUTTON} onClick={onDone}>취소</button>
      <button type="submit" className={SOLID_BUTTON} disabled={busy} aria-busy={busy}>저장하기</button>
    </div>
  </form>;
}

function PostForm({ app, row, onDone }: { app: AppController; row: ClubRow; onDone: () => void }) {
  const [form, setForm] = useState({ always: false, deadline: '', applyUrl: '', instagramUrl: '', summary: '', body: '' });
  const store = useClubPhotos();
  const [posted, setPosted] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [followers, setFollowers] = useState<number | null>(null);
  const tomorrow = new Date(Date.now() + 9 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
  const set = (patch: Partial<typeof form>) => { setForm((cur) => ({ ...cur, ...patch })); setErrors({}); };
  const loadLast = async () => {
    try {
      const last = await app.clubApi.lastPost(row.id);
      if (!last) { app.showToast('불러올 지난 공고가 없어요'); return; }
      set({ always: last.always_open === true, applyUrl: last.apply_url ?? '', instagramUrl: last.instagram_url ?? '', summary: last.summary ?? '', body: last.body ?? '' });
    } catch (error) { app.showToast(clubOpError(error as { message?: string })); }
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
    if (all) { finish(); await showFollowers(); }
    setBusy(false);
  };
  const submit = async () => {
    if (busy || store.preparing) return;
    if (posted) { await sendPhotos(posted); return; }
    const next: Record<string, string> = {};
    if (!form.always && !(deadlineIso(form.deadline) && form.deadline >= tomorrow)) next.deadline = '마감일은 내일부터 고를 수 있어요';
    if (form.applyUrl.trim() && !safeApplyUrl(form.applyUrl.trim())) next.applyUrl = '구글 폼, 네이버 폼 같은 지원서 주소만 쓸 수 있어요';
    if (form.instagramUrl.trim() && !safeInstagramUrl(form.instagramUrl.trim())) next.instagramUrl = '인스타그램 게시물 주소(www.instagram.com/p/…)만 쓸 수 있어요';
    if (form.summary.trim().length > 200) next.summary = '소개는 200자까지 쓸 수 있어요';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const noticeId = await app.clubApi.postOfficial(row.id, { body: form.body.trim() || undefined, deadline: form.always ? null : deadlineIso(form.deadline), always: form.always, applyUrl: form.applyUrl.trim() || null, instagramUrl: form.instagramUrl.trim() || null, summary: form.summary.trim() || null });
      unannounced.current = true;
      if (!open.current) { announceOnClose.current(); return; }
      if (store.photos.length) { setPosted(noticeId); await sendPhotos(noticeId); return; }
      finish();
      await showFollowers();
    } catch (error) { setErrors({ form: clubOpError(error as { message?: string }) }); } finally { setBusy(false); }
  };
  if (followers !== null) return <div className="grid gap-[12px]">
    <p className="m-0 text-[15px] leading-[23px]" role="status">올렸어요. 관심 등록한 {followers}명에게 알림이 가요</p>
    <button type="button" className={GHOST_BUTTON} onClick={onDone}>확인</button>
  </div>;
  return <form className="grid gap-[12px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <fieldset className="m-0 grid min-w-0 gap-[12px] border-0 p-0" disabled={!!posted}>
    <div className="flex justify-end"><button type="button" className={`${TEXT_BUTTON} -mr-[8px]`} onClick={() => { void loadLast(); }}>지난 공고 불러오기</button></div>
    <SwitchRow checked={form.always} onChange={(always) => set({ always })} label="상시 모집" />
    {form.always ? null : <label className={LABEL}>마감일
      <input type="date" className={`${SETTINGS_INPUT} w-full`} value={form.deadline} min={tomorrow} onChange={(event) => set({ deadline: event.currentTarget.value })} />
      {errors.deadline ? <span role="alert" className={ERROR}>{errors.deadline}</span> : null}
    </label>}
    <label className={LABEL}>지원 링크 (선택)
      <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} placeholder="https://forms.gle/…" autoComplete="off" value={form.applyUrl} onChange={(event) => set({ applyUrl: event.currentTarget.value })} />
      {errors.applyUrl ? <span role="alert" className={ERROR}>{errors.applyUrl}</span> : null}
    </label>
    <label className={LABEL}>인스타그램 게시물 링크 (선택)
      <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} placeholder="https://www.instagram.com/p/…" autoComplete="off" value={form.instagramUrl} onChange={(event) => set({ instagramUrl: event.currentTarget.value })} />
      {errors.instagramUrl ? <span role="alert" className={ERROR}>{errors.instagramUrl}</span> : null}
    </label>
    <label className={LABEL}>한 줄 소개 (선택)
      <input className={`${SETTINGS_INPUT} w-full`} maxLength={200} autoComplete="off" value={form.summary} onChange={(event) => set({ summary: event.currentTarget.value })} />
      {errors.summary ? <span role="alert" className={ERROR}>{errors.summary}</span> : null}
    </label>
    </fieldset>
    <ClubStoryFields body={form.body} onBody={(body) => set({ body })} store={store} posted={!!posted} />
    {store.result ? <p role="alert" className={ERROR}>{photoFailureText(store)}</p> : null}
    {errors.form ? <p role="alert" className={ERROR}>{errors.form}</p> : null}
    <div className={FORM_ACTIONS}>
      <button type="button" className={GHOST_BUTTON} onClick={onDone}>{posted ? '닫기' : '취소'}</button>
      {posted && store.result && !store.result.retry ? null : <button type="submit" className={SOLID_BUTTON} disabled={busy || store.preparing} aria-busy={busy}>{posted && !busy ? '사진 다시 올리기' : '올리기'}</button>}
    </div>
  </form>;
}

