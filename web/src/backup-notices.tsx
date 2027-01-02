import { useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes } from 'react';
import { TABS, type AppController } from './app-controller';
import { LOGIN_IDLE_EVENT } from './app-update';
import { HEADER_ICON_BUTTON, SEARCH_BOX } from './cls';
import { boardName, kstDateOf, koreanDate, postedGroup, todayKst, type Notice, type NoticesFile } from './data';
import { Empty } from './empty';
import { PAGE_ROWS } from './list-page';
import { LoginStatus } from './login-screen';
import { MenuSelect } from './menu-select';
import { Brand, DESKTOP_GRID, DesktopDetail, DRAWER_GRID, Icon, MenuIcon, NoticeSidebar, ReadingHeader, setDrawer, ShareButton, SideItem, THREE_COLUMNS, TOPBAR, useDrawerOpen } from './notice-layout';
import { PreviewDetail } from './notice-preview';
import type { NoticeRowsModel } from './notice-rows';
import { BAR_TOP, ListScreen, MORE_ROWS, SideGroup, TOPBAR_FEED, TOPBAR_H1, TOPBAR_TEXT, UPDATED } from './notice-shell';
import { reopenText } from './service-restriction';
import { SiteNote } from './site-note';
import { UpdateBar } from './update-bar';

type TabId = (typeof TABS)[number]['id'];
const SHOWN_TABS = TABS.filter((tab) => tab.id !== 'coop');
/** 설치한 앱의 바로가기(?tab=intern 등)로 열었으면 그 탭부터 보인다. */
const firstTab = (): TabId => SHOWN_TABS.find((tab) => tab.id === new URLSearchParams(location.search).get('tab'))?.id ?? 'all';

/** 이용량 제한으로 로그인과 수집이 멈춘 동안의 화면. 원래 목록 화면과 같은 틀로, 마지막으로 모은 학교 공지를 로그인 없이 찾고 읽는다.
 * 제한이 풀리면 다시 열 때 로그인 화면이 나온다. */
export function BackupNotices({ app, feed }: { app: AppController; feed: NoticesFile }) {
  const [tab, setTab] = useState<TabId>(firstTab);
  const [query, setQuery] = useState('');
  const [board, setBoard] = useState('');
  const [shown, setShown] = useState(PAGE_ROWS);
  const [menu, setMenu] = useState(false);
  const drawerOpen = useDrawerOpen();
  // 아직 아무것도 만지지 않았으면 로그인 화면처럼 새 버전을 바로 적용하고, 만진 뒤에는 알림 줄로 묻는다.
  const [touched, setTouched] = useState(false);
  const idle = !touched && !app.deepId && !app.authBusy;
  useEffect(() => { if (idle) window.dispatchEvent(new Event(LOGIN_IDLE_EVENT)); }, [idle]);
  useEffect(() => {
    const touch = () => setTouched(true), events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const type of events) window.addEventListener(type, touch, { passive: true, once: true });
    return () => { for (const type of events) window.removeEventListener(type, touch); };
  }, []);
  const main = useRef<HTMLElement>(null);
  const scroll = useRef(0);
  const today = todayKst();
  const sources = useMemo(() => new Map(feed.sources.map((source) => [source.id, source])), [feed]);
  const inTab = useMemo(() => feed.notices.filter((notice) => tab === (sources.get(notice.source_id)?.external ? 'intern' : 'all')), [feed, sources, tab]);
  const boards = useMemo(() => {
    const used = new Set(inTab.map((notice) => notice.source_id));
    return [{ id: '', label: tab === 'intern' ? '모든 공고' : '모든 게시판' }, ...feed.sources.filter((source) => used.has(source.id))
      .map((source) => ({ id: source.id, label: boardName(source, source.id) })).sort((a, b) => a.label.localeCompare(b.label, 'ko'))];
  }, [feed, inTab, tab]);
  const found = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return inTab.filter((notice) => (!board || notice.source_id === board)
      && words.every((word) => `${notice.title} ${sources.get(notice.source_id)?.name ?? ''}`.toLowerCase().includes(word)));
  }, [inTab, sources, query, board]);
  const counts = useMemo(() => {
    const intern = feed.notices.filter((notice) => sources.get(notice.source_id)?.external).length;
    return { all: feed.notices.length - intern, intern };
  }, [feed, sources]);
  const open = !!app.deepId, reading = open && !app.isWide;
  const member = tab === 'club' || tab === 'saved';   // 계정이 있어야 볼 수 있는 탭
  const title = TABS.find((item) => item.id === tab)!.label;

  // 휴대폰은 창이, 넓은 화면은 목록 칸이 스크롤된다. 본문을 보고 돌아오면 보던 자리로 간다.
  const wide = () => matchMedia('(min-width: 720px)').matches;
  const scrollTo = (top: number) => { if (wide()) main.current?.scrollTo(0, top); else window.scrollTo(0, top); };
  useLayoutEffect(() => { scrollTo(reading ? 0 : scroll.current); }, [reading]);
  const changed = () => {   // 목록 조건을 바꾸면 상세를 닫고 처음부터 본다
    setShown(PAGE_ROWS); scroll.current = 0;
    if (open) app.leavePreview();
    if (!reading) scrollTo(0);
  };
  const pickTab = (id: TabId) => { setTab(id); setBoard(''); setQuery(''); changed(); };
  const pickBoard = (id: string) => { setBoard(id); changed(); };
  const openRow = (event: MouseEvent, notice: Notice) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!open) scroll.current = (wide() ? main.current?.scrollTop : window.scrollY) ?? 0;
    app.openBackupNotice(notice.id);
  };

  const signIn = () => { void app.signIn(); };
  const detail = !open ? null : app.preview.status === 'idle' || app.preview.status === 'loading'
    ? <LoginStatus /> : <PreviewDetail app={app} onSignIn={signIn} />;
  const share = app.preview.data ? <ShareButton app={app} notice={app.preview.data.notice} /> : null;
  const word = tab === 'intern' ? '공고' : '공지';
  const search = <input type="search" placeholder={`${word} 찾기`} aria-label={`${word} 찾기`} autoComplete="off"
    value={query} onChange={(event) => { setQuery(event.currentTarget.value); changed(); }} />;

  const groups = new Map<string, Notice[]>();
  for (const notice of found.slice(0, shown)) {
    const key = postedGroup(notice.posted_on, today);
    groups.set(key, [...(groups.get(key) ?? []), notice]);
  }
  const picker = <MenuSelect scroll label="게시판" options={boards} value={board} open={menu} setOpen={setMenu} settled={() => app.updateComplete} onPick={pickBoard} />;
  const rows = (items: Notice[]): NoticeRowsModel => ({
    today, selecting: false, savedView: false, open: openRow, toggleSelection: () => {},
    rows: items.map((notice) => ({ notice, source: boardName(sources.get(notice.source_id), ''), read: false, saved: false,
      current: app.deepId === notice.id, selected: false, dim: false, interests: [], ai: null, rule: null })),
  });

  return <>
    <div className="wco-bar" aria-hidden="true"><Brand />성공</div>
    <div data-login={app.authBusy ? 'busy' : idle ? 'idle' : undefined} className={`app backup-notices ${DESKTOP_GRID} ${open && !reading ? THREE_COLUMNS : ''} ${DRAWER_GRID}`}>
      {drawerOpen ? <button type="button" className="fixed inset-0 z-[5] hidden border-0 bg-black/30 min-[720px]:max-[1079px]:block" aria-label="메뉴 닫기" onClick={() => setDrawer(false)} /> : null}
      <NoticeSidebar tabs={SHOWN_TABS} active={tab} counts={counts} onPick={pickTab} drawer footer={<SiteNote links={['terms', 'privacy', 'contact']} className="px-[12px] py-[12px]" />}>
        {member ? null : <SideGroup app={app} id="boards" title="게시판" count={boards.length - 1}>
          {boards.map((item) => <SideItem key={item.id} label={item.label} count={null} active={board === item.id} onClick={() => pickBoard(item.id)} />)}
        </SideGroup>}
      </NoticeSidebar>

      <main ref={main} className="list-pane min-[720px]:relative min-[720px]:min-h-0 min-[720px]:overflow-y-auto min-[720px]:bg-surface min-[720px]:pb-[32px] max-[719px]:pb-[calc(var(--tabbar-h)+24px+env(safe-area-inset-bottom))] min-[1080px]:border-r min-[1080px]:border-line">
        {reading ? <>
          <ReadingHeader onBack={app.leavePreview} actions={share} />
          <div className="reading px-[var(--gutter)] pt-[16px] pb-[32px] min-[720px]:px-[24px]">{detail}</div>
        </> : <>
          <header className={`${TOPBAR} ${TOPBAR_FEED} ${BAR_TOP}`}>
            <button type="button" className={`${HEADER_ICON_BUTTON} max-[719px]:hidden! min-[1080px]:hidden! -ml-[8px]`} aria-label="메뉴 열기" aria-expanded={drawerOpen} onClick={() => setDrawer(true)}><MenuIcon /></button>
            <Brand className="brand-mark narrow-only min-[720px]:hidden! mr-[8px] h-[36px] w-[36px] flex-none text-accent" />
            <div className={TOPBAR_TEXT}>
              <h1 className={`${TOPBAR_H1} max-[719px]:text-[24px] max-[719px]:leading-[32px] max-[719px]:font-bold`}>{title}</h1>
              <p className={`${UPDATED} text-ink-2`}>{member ? '' : `${found.length}건, `}{koreanDate(kstDateOf(feed.generated_at))} 기준</p>
            </div>
            {member ? null : <label className={`${SEARCH_BOX} wide-only max-[719px]:hidden min-[720px]:h-[36px] min-[720px]:w-[260px] min-[720px]:px-[12px]`}><Icon name="search" />{search}</label>}
          </header>
          <ListScreen>
            {member ? null : <div className="tools narrow-only px-[var(--gutter)] pt-[4px] pb-0 min-[720px]:hidden!"><label className={SEARCH_BOX}><Icon name="search" />{search}</label></div>}
            <section aria-label="서비스 상태" className="mx-[var(--gutter)] mt-[12px] mb-[4px] flex flex-wrap items-center justify-between gap-x-[16px] gap-y-[8px] rounded-md bg-sunken px-[16px] py-[12px] min-[720px]:mx-[24px]">
              <div className="min-w-0 flex-1 basis-[280px] text-[14px] leading-[21px] text-ink-2 break-keep">
                <p className="m-0 text-[15px] leading-[22px] font-semibold text-ink">로그인과 새 공지 수집이 잠시 중단됐습니다</p>
                <p className="m-0 mt-[2px]">데이터베이스(Supabase)의 한 달 이용량을 넘겼습니다. {reopenText(today)}</p>
                <p className="m-0 mt-[2px]">그 전에 로그인을 열기 위해 계정 정보를 OCI 서버로 옮길 예정입니다</p>
                {app.authError ? <p className="m-0 mt-[6px] text-danger" role="alert">{app.authError}</p> : null}
              </div>
              <div className="flex flex-wrap items-center gap-[8px]">
                <button type="button" className="min-h-[44px] rounded-md border border-line bg-surface px-[16px] text-[15px] font-semibold text-ink [@media(hover:hover)]:hover:bg-hover active:bg-hover disabled:opacity-60" disabled={app.authBusy} onClick={signIn}>{app.authBusy ? '확인 중' : '로그인 다시 시도'}</button>
                <a className="inline-flex min-h-[44px] items-center rounded-md px-[12px] text-[15px] font-medium text-ink-2 underline underline-offset-4 [@media(hover:hover)]:hover:bg-hover active:bg-hover" href="./privacy.html#s8">바뀐 처리방침</a>
              </div>
            </section>
            {member ? <Empty title={tab === 'saved' ? '저장한 공지는 로그인해야 볼 수 있습니다' : '동아리·학회 모집은 로그인해야 볼 수 있습니다'} body="저장해 둔 내용은 지워지지 않았습니다. 로그인이 다시 열리면 그대로 보입니다" />
              : found.length ? [...groups].map(([heading, items], index) => <section key={heading} className={`group ${index ? 'mt-[20px] min-[720px]:mt-[8px]' : ''}`} aria-label={heading}>
                <div className="group-head mx-[var(--gutter)] mt-[4px] mb-0 flex min-h-[44px] items-center justify-between min-[720px]:m-0 min-[720px]:min-h-0 min-[720px]:px-[24px] min-[720px]:py-[6px]"><h2 className="shrink-0 text-[13px] leading-[18px] font-semibold text-ink-3 min-[720px]:text-[12px] min-[720px]:leading-[16px]">{heading}</h2>{index ? null : picker}</div>
                <notice-rows-screen model={rows(items)} />
              </section>)
              : <><div className="group-head mx-[var(--gutter)] mt-[4px] flex min-h-[44px] items-center justify-end min-[720px]:mx-[24px]">{picker}</div><Empty title={`찾는 ${word}가 없습니다`} body="다른 낱말로 찾거나 모든 게시판을 골라 주세요" /></>}
            {!member && found.length > shown ? <button type="button" className={MORE_ROWS} onClick={() => setShown(shown + PAGE_ROWS)}>더 보기</button> : null}
            <SiteNote links={['terms', 'privacy', 'contact']} className="px-[var(--gutter)] pt-[16px] min-[720px]:hidden!" />
          </ListScreen>
        </>}
      </main>
      <DesktopDetail shown={open && !reading} header={<>
        <button type="button" className={HEADER_ICON_BUTTON} aria-label="상세 칸 닫기" onClick={app.leavePreview}><Icon name="close" /></button>
        <div className="detail-actions flex gap-[8px]">{share}</div>
      </>}>{reading ? null : detail}</DesktopDetail>
    </div>
    <nav className="tabbar glass fixed inset-x-0 bottom-0 z-[3] flex h-[calc(var(--tabbar-h)+env(safe-area-inset-bottom))] select-none border-t border-line pb-[env(safe-area-inset-bottom)] [-webkit-user-select:none] min-[720px]:hidden!" aria-label="보기" hidden={reading}>
      {SHOWN_TABS.map((item) => <button type="button" key={item.id} className="flex min-h-[44px] min-w-[44px] flex-1 flex-col items-center justify-center gap-[2px] border-0 bg-transparent text-[13px] leading-[18px] font-semibold text-ink-2 aria-[current=page]:font-bold aria-[current=page]:text-accent" aria-current={tab === item.id ? 'page' : 'false'}
        onClick={() => pickTab(item.id)}><Icon name={item.icon} /><span>{item.label}</span></button>)}
    </nav>
    <UpdateBar />
  </>;
}
