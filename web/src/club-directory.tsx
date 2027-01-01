import { useEffect, useLayoutEffect, useState, useRef } from 'react';
import { EMPTY_CLUB_FORM, officialInput, validateClubForm, type ClubForm, type ClubFormErrors } from './club-apply';
import { CLUB_ERROR, CLUB_LABEL, ClubPostFields } from './club-post-fields';
import { photoFailureText, useClubPhotos } from './club-story-fields';
import { MESSAGE_MAX, clubOpError, STATUS_CLASS, STATUS_LABEL, clubLinks, clubMeta, clubSummary, matchClub, groupClubs, type ClubGroup, safeClubLink, LINK_LABEL, clubIds, isFollowed, type ClubOpen, type ClubRow, type ClubStatus } from './club-directory-model';
import type { AppController } from './app-controller';
import { ERROR_TEXT, FORM_ACTIONS, GHOST_BUTTON, HEADER_ICON_BUTTON, NOTE_TEXT, SEARCH_BOX, SECTION_TITLE, SETTINGS_INPUT, SKELETON_BAR, SOLID_BUTTON, STATUS_META, SWITCH, SWITCH_ONLY } from './cls';
import { Empty } from './empty';
import { Icon } from './notice-layout';
import { OverlaySheet } from './overlay-sheet';
import { BackToGroups, GroupGrid, SwitchRow, useDelayed } from './ui';

const AREA = 'min-h-[88px] w-full resize-y leading-[22px]';
const RANK: Record<ClubStatus, number> = { closing_soon: 3, open: 2, upcoming: 1, closed: 0 };
const bestOpen = (list: readonly ClubOpen[] | undefined): ClubOpen | null => list?.length ? [...list].sort((a, b) => RANK[b.status] - RANK[a.status])[0] : null;

const MINE = 'mine';
/** '알림 받는 동아리' 제목 한 줄: 이름과 수 ··· 꺾쇠. 펼치면 제목이 상단 막대 아래에 붙어 있어 어디서든 접는다. */
const GROUP_HEAD = '[@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[56px] w-full cursor-pointer items-center justify-between gap-[12px] border-0 bg-transparent px-0 text-left text-[15px] font-semibold text-ink';
const GROUP_STICKY = 'sticky top-[calc(var(--wco-h)+65px+env(safe-area-inset-top))] z-[1] bg-bg min-[720px]:top-[var(--head-h)] min-[720px]:bg-surface';

/** 누른 줄과, 누를 때 그 줄이 목록 안에서 있던 높이(`from`)·화면의 스크롤 위치(`scroll`). */
type Anchor = { el: HTMLElement; ids: number[]; pane: HTMLElement; from: number; top: number; scroll: number };
const offsetIn = (el: HTMLElement, root: HTMLElement) => el.getBoundingClientRect().top - root.getBoundingClientRect().top;

/** 누른 줄 위에 줄이 생기거나 사라진 만큼 같은 프레임에 스크롤해, 누른 줄이 화면에서 움직이지 않게 한다.
 *  누를 때의 위치를 기준으로 절대값을 넣는다. 목록이 줄며 브라우저가 먼저 스크롤을 당긴 만큼을 두 번 빼지 않는다.
 *  화면이 짧아 그만큼 내릴 수 없으면 아래에 모자란 만큼 빈 자리를 둔다. 나가면 사라진다. */
function useKeepPlace(app: AppController) {
  const root = useRef<HTMLDivElement>(null), spacer = useRef<HTMLDivElement>(null), anchor = useRef<Anchor | null>(null);
  useLayoutEffect(() => {
    const held = anchor.current, box = root.current;
    if (!held || !box) return;
    if (!held.el.isConnected) { anchor.current = null; return; }
    const top = offsetIn(held.el, box);
    if (top !== held.top) {
      held.top = top;
      const { pane } = held, goal = held.scroll + top - held.from;
      pane.scrollTop = goal;
      // 화면보다 짧은 동안은 빈 자리를 늘려도 바로 스크롤되지 않아 몇 번 더 잰다.
      for (let i = 0; i < 3 && spacer.current && goal - pane.scrollTop >= 1; i++) {
        spacer.current.style.height = `${spacer.current.offsetHeight + Math.ceil(goal - pane.scrollTop) + (pane.clientHeight - Math.min(pane.clientHeight, box.offsetHeight))}px`;
        pane.scrollTop = goal;
      }
    }
    if (!held.ids.some((id) => app.clubDir.followBusy.has(id)) && app.clubDir.detailId == null) anchor.current = null;
  });
  const hold = (el: HTMLElement | null, ids: number[]) => {
    const box = root.current;
    if (!el || !box) return;
    const list = box.closest<HTMLElement>('.list-pane');
    const pane = list && /auto|scroll/.test(getComputedStyle(list).overflowY) ? list : document.scrollingElement as HTMLElement;
    const top = offsetIn(el, box);
    anchor.current = { el, ids, pane, from: top, top, scroll: pane.scrollTop };
  };
  return { root, spacer, hold, release: () => { anchor.current = null; } };
}

const ROW_FOCUS = 'scroll-mt-[calc(var(--wco-h)+65px+env(safe-area-inset-top)+64px)] min-[720px]:scroll-mt-[calc(var(--head-h)+64px)]';

/** 동아리 고르기(설정 › 동아리·학회). 위에 켠 곳, 아래에서 검색하거나 묶음 칸을 골라(게시판 고르기와 같은 방식), 줄 오른쪽 스위치로 새 모집 글 알림을 켠다. */
export function ClubDirectory({ app }: { app: AppController }) {
  const dir = app.clubDir;
  // 검색어는 이 화면에 있는 동안만 남는다. 상세 창을 닫고 돌아와도 그대로다.
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const place = useKeepPlace(app);
  // 위 묶음에 둘 줄: 처음 열 때 켜져 있던 곳과 이 화면에서 켠 곳. 꺼도 나가기 전까지 남아 바로 되돌린다. 저장에 실패한 켜기는 남기지 않는다.
  // 열려 있는 동안 다른 기기에서 켠 곳은 보던 목록이 밀리지 않게 다음에 열 때 올린다(개수와 스위치는 바로 맞춘다).
  const [kept, setKept] = useState<{ owner: string | null; ids: ReadonlySet<number> }>({ owner: null, ids: new Set() });
  const pressed = useRef(new Set<number>());
  dir.followBusy.forEach((id) => pressed.current.add(id));
  const first = kept.owner !== app.authUserId;
  const own = first ? new Set<number>() : kept.ids;
  const fresh = [...dir.follows].filter((id) => !dir.followBusy.has(id) && !own.has(id) && (first || pressed.current.has(id)));
  if (dir.status === 'ready' && (first || fresh.length)) setKept({ owner: app.authUserId, ids: new Set([...own, ...fresh]) });
  useEffect(() => { void app.loadClubDirectory(); void app.loadClubOperator(); }, [app.authUserId]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void app.loadClubOpenLate(); }, [app.notices, dir.status]);   // eslint-disable-line react-hooks/exhaustive-deps
  // 이름 순: 서버는 켠 순서를 주지 않고, 다시 들어와도 같은 자리에 있다.
  const mine = dir.clubs.filter((row) => isFollowed(row, own) || clubIds(row).some((id) => dir.followBusy.has(id) && dir.follows.has(id))).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  const count = dir.clubs.filter((row) => isFollowed(row, dir.follows)).length;
  const searching = !!query.trim();
  const found = searching ? dir.clubs.filter((row) => matchClub(row, query)) : [];
  const search = (next: string) => { place.release(); setQuery(next); };
  const groups = groupClubs(dir.clubs);
  const current = groups.find((item) => item.id === dir.group) ?? null;
  const picker = useRef<HTMLDivElement>(null);
  useEffect(() => { app.syncClubGroup(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  // 묶음을 들어가거나 나올 때 고르기의 첫 줄이 위에 가려져 있으면 보이는 곳으로 옮긴다.
  const shownGroup = useRef(dir.group);
  useLayoutEffect(() => {
    if (shownGroup.current === dir.group) return;
    shownGroup.current = dir.group;
    place.release();
    const el = picker.current;
    if (el && el.getBoundingClientRect().top < parseFloat(getComputedStyle(el).scrollMarginTop)) el.scrollIntoView({ block: 'start' });
  });
  const items = (list: readonly ClubRow[], grouped: boolean, hideOrg: boolean) => list.map((row) => <ClubItem key={row.id} app={app} row={row} grouped={grouped} hideOrg={hideOrg} onPress={place.hold} />);
  const list = (label: string, rows: readonly ClubRow[], grouped: boolean, hideOrg = false) => <ul className="m-0 list-none border-t border-line p-0" aria-label={label}>{items(rows, grouped, hideOrg)}</ul>;
  const mineOpen = dir.groups[MINE] ?? true;
  // 단과대 묶음은 소속(학과)을 소제목으로 한 번만 적는다. 소속이 묶음 이름과 같으면 소제목도 없다.
  const inGroup = (group: ClubGroup) => {
    const orgs = [...new Set(group.rows.map((row) => (row.kind === 'college' ? row.org ?? '' : '')))];
    return orgs.map((org) => {
      const rows = orgs.length > 1 || org ? group.rows.filter((row) => (row.org ?? '') === org) : group.rows;
      return <div key={org}>
        {org && org !== group.label ? <h3 className="m-0 pt-[12px] pb-[2px] text-[13px] leading-[18px] font-semibold text-ink-2">{org}</h3> : null}
        {list(org || group.label, rows, true, true)}
      </div>;
    });
  };
  return <div ref={place.root} className="club-directory min-w-0 [overflow-anchor:none]">
    {dir.status === 'error' ? <Empty title="동아리를 불러오지 못했습니다" body="잠시 뒤 다시 시도해 주세요" action="다시 불러오기" onAction={() => { void app.loadClubDirectory(true); }} />
      : dir.status !== 'ready' && !dir.clubs.length ? <Loading />
      : !dir.clubs.length ? <Empty title="아직 동아리가 없습니다" body="동아리가 등록되면 여기에 표시됩니다" />
      : <div className="mx-[var(--gutter)] pb-[24px] min-[720px]:mx-[24px]">
        {mine.length ? <section className="club-group border-b border-line">
          <h2 className={`m-0 ${mineOpen ? GROUP_STICKY : ''}`}>
            <button type="button" className={GROUP_HEAD} aria-expanded={mineOpen} aria-controls="club-group-mine" onClick={(event) => {
              place.release();
              app.setClubDirGroup(MINE, !mineOpen);
              // 붙어 있는 제목으로 긴 묶음을 접으면 보던 자리가 사라진다. 접은 묶음이 화면에 남게 옮긴다.
              const section = event.currentTarget.closest('section');
              if (mineOpen) requestAnimationFrame(() => section?.scrollIntoView({ block: 'nearest' }));
            }}>
              <span>알림 받는 동아리 <span className="font-normal text-ink-3">{count}</span></span>
              <svg className={`size-[20px] flex-none fill-none stroke-current text-ink-3 [stroke-width:1.8] [stroke-linecap:round] [stroke-linejoin:round] transition-transform duration-150 motion-reduce:transition-none ${mineOpen ? 'rotate-180' : ''}`} viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
            </button>
          </h2>
          {count ? <DevicePush app={app} /> : null}
          <div id="club-group-mine" hidden={!mineOpen}>{mineOpen ? list('알림 받는 동아리', mine, false) : null}</div>
        </section> : null}
        <div ref={picker} className={`${ROW_FOCUS} grid grid-cols-[minmax(0,1fr)] gap-[8px] pt-[12px]`}>
          <label className={SEARCH_BOX}><Icon name="search" />
            <input ref={input} type="search" className="[&::-webkit-search-cancel-button]:appearance-none" placeholder="이름이나 학과로 찾기" aria-label="동아리 검색" autoComplete="off" value={query}
              onChange={(event) => search(event.currentTarget.value)} />
            {query ? <button type="button" className={`${HEADER_ICON_BUTTON} -mr-[14px] size-[44px]!`} aria-label="검색어 지우기" onClick={() => { search(''); input.current?.focus(); }}><Icon name="close" /></button> : null}</label>
          {searching
            ? found.length ? list('검색 결과', found, false) : <Empty title={`'${query.trim()}'에 맞는 동아리가 없습니다`} body="다른 단어로 찾아보세요" />
            : current
              ? <div>
                <BackToGroups current={current.label} noun="묶음" onBack={() => app.closeClubGroup()} />
                {inGroup(current)}
              </div>
              : <GroupGrid label="동아리 묶음 선택" names={groups.map((item) => item.label)} onPick={(label) => app.openClubGroup(label)} />}
        </div>
      </div>}
    <div ref={place.spacer} aria-hidden="true" />
  </div>;
}

/** 켠 동아리가 있는데 이 기기 알림이 꺼져 있으면 이유와 할 일 한 줄. 켠 곳 묶음 제목 바로 아래에 둔다. */
function DevicePush({ app }: { app: AppController }) {
  const status = app.pushStatus;
  if (status === 'on' || status === 'checking') return null;
  return <div className="flex min-h-[60px] flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px] border-t border-line py-[8px]" role="status">
    <p className="m-0 text-[14px] leading-[20px] text-ink-2 break-keep">{status === 'denied' ? '브라우저 설정에서 알림을 허용하면 받을 수 있습니다'
      : status === 'unsupported' ? '이 브라우저는 알림을 지원하지 않습니다' : '이 기기 알림 꺼짐'}</p>
    {status === 'off' || status === 'busy' ? <button type="button" className={GHOST_BUTTON} disabled={status === 'busy'} onClick={() => { void app.enablePush(); }}>알림 켜기</button> : null}
    {app.pushError ? <p className={`${ERROR_TEXT} w-full`} role="alert">{app.pushError}</p> : null}
  </div>;
}

function Loading() {
  const shown = useDelayed();
  return shown ? <div className="mx-[var(--gutter)] grid gap-[16px] pt-[16px] min-[720px]:mx-[24px]" role="status" aria-label="동아리를 불러오는 중">
    <span className={`${SKELETON_BAR} w-[50%]`} /><span className={`${SKELETON_BAR} w-[70%]`} /><span className={`${SKELETON_BAR} w-[40%]`} />
  </div> : null;
}

/** `grouped`: 분류 묶음 안의 줄은 묶음 제목이 말한 분류·캠퍼스를 다시 적지 않는다. */
function ClubItem({ app, row, grouped, hideOrg, onPress }: { app: AppController; row: ClubRow; grouped: boolean; hideOrg: boolean; onPress: (el: HTMLElement | null, ids: number[]) => void }) {
  const dir = app.clubDir;
  const on = isFollowed(row, dir.follows), busy = clubIds(row).some((id) => dir.followBusy.has(id));
  const open = bestOpen(dir.open.get(row.id));
  const detail = grouped ? [hideOrg ? null : row.org, clubSummary(row)].filter(Boolean).join(' · ') : clubSummary(row) || row.org || clubMeta(row);
  return <li className="[@media(hover:hover)]:hover:bg-hover flex min-h-[64px] w-full min-w-0 items-center gap-[4px] border-b border-line last:border-b-0">
    <button type="button" className={`${ROW_FOCUS} active:bg-hover flex min-h-[64px] min-w-0 flex-1 cursor-pointer flex-col justify-center gap-[2px] rounded-sm border-0 bg-transparent py-[8px] pr-[8px] pl-0 text-left text-ink`} onClick={(event) => { onPress(event.currentTarget.closest('li'), clubIds(row)); app.openClubDetail(row.id); }}>
      <span className="flex min-w-0 items-center gap-[8px]">
        <span className="line-clamp-2 min-w-0 text-[15px] font-medium break-keep [overflow-wrap:anywhere]">{row.name}</span>
        {open ? <span className={`${STATUS_META} ${STATUS_CLASS[open.status]}`}>{STATUS_LABEL[open.status]}</span> : null}
      </span>
      {detail ? <span className="truncate text-[13px] leading-[18px] text-ink-2">{detail}</span> : null}
    </button>
    <button type="button" role="switch" className={`${SWITCH_ONLY} ${ROW_FOCUS} aria-disabled:opacity-[0.55] [@media(hover:hover)]:hover:enabled:bg-transparent!`} aria-checked={on} aria-label={`${row.name} 알림 받기`} aria-disabled={busy || undefined} onClick={(event) => { onPress(event.currentTarget.closest('li'), clubIds(row)); void app.toggleClubFollow(row.id, !on); }}>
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
  const on = isFollowed(row, dir.follows), operatorId = clubIds(row).find((id) => dir.opClubs.has(id));
  return <OverlaySheet title={row.name} centered onClose={() => app.closeClubDetail()}>
    <p className={`${NOTE_TEXT} mt-[4px]`}>{clubMeta(row)}{row.org ? ` · ${row.org}` : ''}</p>
    {summary ? <p className="mt-[12px] mb-0 text-[15px] leading-[23px] break-keep">{summary}</p> : null}
    {links.length ? <div className="mt-[12px] flex flex-wrap gap-[8px]" aria-label="공식 채널">
      {links.map((link) => <a key={link.href} className={GHOST_BUTTON} href={link.href} target="_blank" rel="noopener noreferrer nofollow">{link.label}</a>)}
    </div> : null}
    <div className="box mt-[12px] rounded-md border border-line px-[16px]">
      <SwitchRow checked={on} busy={clubIds(row).some((id) => dir.followBusy.has(id))} onChange={(next) => { void app.toggleClubFollow(row.id, next); }} label="새 모집 글 알림 받기" />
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

const REQUEST_TEXT: Record<string, string> = { pending: '확인 중', approved: '운영진으로 등록됐습니다', rejected: '이번에는 승인하지 못했습니다' };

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
  if (mine && mine.status === 'pending') return <p className={`${NOTE_TEXT} mt-[16px]`} role="status">신청했습니다 · {REQUEST_TEXT.pending}</p>;
  return <div className="mt-[12px]">
    {mine ? <p className={`${NOTE_TEXT} mb-[4px]`} role="status">{REQUEST_TEXT[mine.status] ?? mine.status}{mine.status === 'rejected' && mine.reject_reason ? ` · ${mine.reject_reason}` : ''}</p> : null}
    {openForm ? <form className="grid gap-[12px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label className={CLUB_LABEL}>운영진 확인 메시지
        <textarea className={`${SETTINGS_INPUT} ${AREA}`} rows={3} maxLength={MESSAGE_MAX} value={message} placeholder="예: 이번 학기 회장입니다" onChange={(event) => { setMessage(event.currentTarget.value); setError(''); }} />
      </label>
      {error ? <p role="alert" className={CLUB_ERROR}>{error}</p> : null}
      <div className={FORM_ACTIONS}>
        <button type="button" className={GHOST_BUTTON} onClick={() => setOpenForm(false)}>닫기</button>
        <button type="submit" className={SOLID_BUTTON} disabled={busy} aria-busy={busy}>신청하기</button>
      </div>
    </form> : <button type="button" className={GHOST_BUTTON} onClick={() => setOpenForm(true)}>이 동아리 운영진 신청하기</button>}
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
    if (summary.trim().length > 200) next.summary = '소개는 200자까지 쓸 수 있습니다';
    for (const type of LINK_TYPES) if (urls[type].trim() && !safeClubLink(type, urls[type].trim())) next[type] = `${LINK_LABEL[type]} 주소를 다시 확인해 주세요`;
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      await app.clubApi.updateProfile(row.id, summary.trim(), LINK_TYPES.filter((type) => urls[type].trim()).map((type) => ({ type, url: urls[type].trim() })));
      await app.loadClubDirectory(true);
      app.showToast('저장했습니다');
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
    app.showToast(store.left() ? '글은 올렸습니다. 사진은 다 올라가지 않았습니다' : '올렸습니다');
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
    <p className="m-0 text-[15px] leading-[23px]" role="status">올렸습니다. 확인한 뒤에 보입니다</p>
    <button type="button" className={GHOST_BUTTON} onClick={onDone}>확인</button>
  </div>;
  if (followers !== null) return <div className="grid gap-[12px]">
    <p className="m-0 text-[15px] leading-[23px]" role="status">올렸습니다. 관심 등록한 {followers}명에게 알림이 갑니다</p>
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

