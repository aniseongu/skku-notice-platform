// 앱 화면. 상태와 동작은 AppController가 맡고, 이 파일은 구독해서 그리기만 한다.
// 그림자 DOM을 쓰지 않아 전역 토큰과 글꼴을 그대로 받는다. 학교 글자는 React가 자동으로 이스케이프한다.
import { LOGIN_REQUIRED_BOARDS } from './skku-boards';
import { safeOriginUrl } from './club-apply';
import { UpdateBar } from './update-bar';
import { aiConnectModel } from './ai-connect-model';
import { loadedSavedReorder, useScreenLoaded, warmScreens } from './lazy-screens';
import { visibleTracks } from './graduation-assessment';
import { Fragment, lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject, useLayoutEffect } from 'react';
import { applyBoardOrder } from './board-order';
import { BoardRequestNotice, useBoardRequestNotice } from './board-request-notice';
import { type IconName, type Notice, boardName, keywordMatches, deadlineGroup, deadlinePassed, kstDateOf, postedGroup, safeUrl, todayKst } from './data';
import { APP_NAME } from './brand';
import type { FeedbackKind } from './feedback';
import { installMode, isStandalone } from './install-hint';
import { CHECKBOX, GHOST_BUTTON, CHEVRON_RIGHT, CHIP, CHIPS, CHIP_ADD, HEADER_ICON_BUTTON, NOTE_TEXT, OPTION_HOVER, SELECT_BAR_GHOST, SELECT_BAR_TEXT, SOLID_BUTTON, TEXT_BUTTON, SEARCH_BOX } from './cls';
import { SiteNote } from './site-note';
import { enterDetail, enterList, leaveList, markBack } from './motion';
import { authClient } from './auth';
import { OPPORTUNITY_LABELS, OPPORTUNITY_STATUSES, type OpportunityStatus } from './opportunities';
import { InboxPage, type InboxModel } from './inbox-view';
import { OverlaySheet } from './overlay-sheet';
import { ClubFormHost } from './club-form-host';
import { ClubAsk } from './club-ask';
import { PolicyAsk } from './policy-sheet';
import { ClubOnlyScreen } from './club-only-screen';
import { ClubDetailSheet } from './club-directory';
import { isFollowed } from './club-directory-model';
import { CLUB_KINDS } from './club-kinds';
import { Empty } from './empty';
import { SegmentedChoice } from './segmented-choice';
import { useScrollBars } from './scroll-bars';
import { useBottomBounce } from './bottom-bounce';
import { PAGE_ROWS, pagedTab } from './list-page';
import { summarize } from './explore-map';
import type { ExploreModel } from './explore-map-view';
import { type AppController, ACCOUNT_WAIT_LIMIT_MS, CLUB_FEDERATION, STALE_MS, TABS, remember, settingsTitle } from './app-controller';
import type { UserProfile } from './profile';
import { Avatar } from './ui';
import { InstallBanner, installBannerWanted } from './install-banner';
import { PushSheet, pushSheetShown } from './push-sheet';
import { AiKeySheet } from './ai-key-sheet';
import { LoginScreen, LoginStatus } from './login-screen';
import { BackupNotices } from './backup-notices';
import { NoticePreview } from './notice-preview';
import { Brand, DESKTOP_GRID, DRAWER_GRID, MenuIcon, setDrawer, useDrawerOpen, DesktopDetail, Icon, NoticeSidebar, ReadingHeader, SaveButton, ShareButton, SharedNoticeEmpty, SHARED_COLUMNS, SIDE_ITEM, SIDE_ITEM_IDLE, SideItem, THREE_COLUMNS, TOPBAR } from './notice-layout';
import type { CanvasMode } from './devices';
import type { NotifyKind } from './preferences';
import { bodyInterests, recruitmentClosed, withMyDeadline } from './notice-view';
import { MenuSelect, MENU_TRIGGER, MENU_CHEVRON, MENU_OPTIONS, MENU_OPTION, MENU_CHECK, moveFocus } from './menu-select';
import { reopenText, restriction } from './service-restriction';
import './notice-rows';   // 목록 줄 요소(notice-rows-screen)를 등록한다. 값을 가져오지 않아도 빠지지 않게 모듈째 가져온다

const SavedReorderScreen = lazy(() => import('./saved-reorder'));
const Onboarding = lazy(() => import('./onboarding').then((m) => ({ default: m.Onboarding })));
import './notice-detail';

const SHORTCUTS: { group: string; items: [string, string[]][] }[] = [
  { group: '목록', items: [['다음 공지', ['J']], ['이전 공지', ['K']], ['원문 열기', ['Enter']], ['저장하기', ['S']], ['상세 칸 닫기', ['Esc']]] },
  { group: '이동', items: [['성대 공지', ['1']], ['인턴 공고', ['2']], ['현장실습', ['3']], ['저장', ['4']], ['동아리·학회', ['5']], ['검색', ['/']]] },
  { group: '그 밖', items: [['공지 다시 가져오기', ['R']], ['설정 닫기', ['Esc']], ['단축키 보기', ['?']]] },
];

// 단축키 표시(Primer KeybindingHint 방식: 키 하나에 kbd 하나, 사방 1px 테두리). 화면 낭독기에는 aria-keyshortcuts로 알린다.
// 마우스와 키보드가 있는 기기에서만 보인다(휴대폰에는 단축키가 없다). 그 조건은 base.css의 .kbd-group 한 줄이 맡는다.
const KBD = 'kbd inline-flex h-[20px] min-w-[20px] items-center justify-center rounded-[4px] border bg-transparent px-[5px] [font:500_11px/1_var(--font)] tracking-[0]';
const KBD_IDLE = 'border-line text-ink-3';
const KBD_ON_SOLID = 'border-[color-mix(in_oklch,var(--on-accent)_40%,transparent)] text-on-accent';
const Kbd = ({ keys, className = '', onSolid = false }: { keys: string[]; className?: string; onSolid?: boolean }) =>
  <span className={`kbd-group inline-flex gap-[4px] ${className}`} aria-hidden="true">{keys.map((key) => <kbd className={`${KBD} ${onSolid ? KBD_ON_SOLID : KBD_IDLE}`} key={key}>{key}</kbd>)}</span>;

const BellIcon = () => <svg className="i size-[22px] flex-none fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round]" aria-hidden="true" viewBox="0 0 24 24"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg>;
/** 알림함 열기. 로그인한 계정에만 보이고, 안 읽은 알림이 있으면 점 하나만 더한다. */
function InboxButton({ app, trigger }: { app: AppController; trigger: RefObject<HTMLButtonElement | null> }) {
  if (!app.authUserId) return null;
  const unread = app.inboxUnread;
  return <button type="button" ref={trigger} className={`${HEADER_ICON_BUTTON} relative`} aria-haspopup="dialog" aria-expanded={app.inboxOpen} aria-label={unread ? `알림함, 안 읽은 알림 ${unread}개` : '알림함'} title="알림함" onClick={app.openInbox}>
    <BellIcon />{unread ? <span className="absolute top-[10px] right-[11px] size-[8px] rounded-full bg-accent min-[720px]:top-[6px] min-[720px]:right-[7px]" aria-hidden="true" /> : null}
  </button>;
}
const CompassIcon = () => <svg className="i size-[22px] flex-none fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round]" aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /></svg>;
/** 저장 화면 머리의 탐험 지도 단추. 로그인했고 기록이 하나라도 있을 때만 보인다. */
function ExploreButton({ app }: { app: AppController }) {
  const recorded = app.view === 'saved' && app.authUserId ? app.exploreItems().length : 0;
  if (!recorded) return null;
  return <button type="button" className={`${HEADER_ICON_BUTTON} relative group/map`} aria-label={`탐험 지도, 기록한 활동 ${recorded}개`} onClick={app.openExploreMap}>
    <CompassIcon />
    <span aria-hidden="true" className="explore-tooltip pointer-events-none invisible absolute top-full left-1/2 z-20 -translate-x-1/2 rounded-sm bg-ink px-[8px] py-[3px] text-[12px] whitespace-nowrap text-bg [@media(hover:hover)]:group-hover/map:visible group-focus-visible/map:visible">탐험 지도</span>
  </button>;
}
const GearIcon = () => <svg className="i size-[22px] flex-none fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round]" aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" />
  <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>;

// 커스텀 엘리먼트 경계의 model은 속성으로 전달한다(React 19는 요소에 있는 속성은 property로 넣는다).
type ModelElement = { model?: unknown };
declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'notice-rows-screen': ModelElement & React.HTMLAttributes<HTMLElement>;
      'notice-detail-screen': ModelElement & React.HTMLAttributes<HTMLElement> & React.Attributes;
      'platform-settings-screen': ModelElement & React.HTMLAttributes<HTMLElement>;
    }
  }
}

const SIDEBAR_WIDTH = matchMedia('(min-width: 720px)');
const watchSidebar = (changed: () => void) => { SIDEBAR_WIDTH.addEventListener('change', changed); return () => SIDEBAR_WIDTH.removeEventListener('change', changed); };
/** 720px부터는 왼쪽 사이드바(좁으면 서랍)가 있다. */
const useSidebarShown = () => useSyncExternalStore(watchSidebar, () => SIDEBAR_WIDTH.matches);

export function NoticeShell({ app }: { app: AppController }) {
  useSyncExternalStore(app.subscribe, app.getVersion);
  const inboxTrigger = useRef<HTMLButtonElement>(null);
  const beside = useSidebarShown();
  const drawerOpen = useDrawerOpen();
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDrawer(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);
  // 화면이 반영된 뒤에 포커스 이동 같은 후속 작업이 풀리게 알린다.
  useEffect(() => { app.commit(); app.resumeClubIntent(); app.resumeDeepLink(); });
  // 직접 주소와 앞으로 가기 모두 권한이 확인되기 전에는 관리자 제목을 표시하지 않는다.
  const adminLocked = app.view === 'settings' && app.settingsSection === 'admin' && !app.isAdmin;
  useLayoutEffect(() => {
    if (adminLocked && app.authReady && app.authUserId && app.adminChecked) app.openSettingsHome();
  }, [app, adminLocked, app.authReady, app.authUserId, app.adminChecked]);
  // 로그인 전 화면은 서버가 넣은 검색용 제목(첫 화면·공지 제목)을 그대로 둔다.
  useEffect(() => {
    if (!app.authReady || app.gated) return;
    document.title = app.view === 'settings' && !adminLocked ? `${settingsTitle()} - ${APP_NAME}` : APP_NAME;
  });
  // 처음 열 때 첫 목록이 오기 전에는 짧은 불러오기 문구 하나만 둔다(캐시가 없을 때 목록 틀과 다른 문구가 한 번 더 비치지 않게). 한 번 목록이 보인 뒤의 재조회로는 되돌아가지 않는다.
  const listShownFor = useRef<string | null | undefined>(undefined);
  const settingsShownFor = useRef<string | null | undefined>(undefined);
  const shownAccount = useRef(app.authUserId);
  if (shownAccount.current !== app.authUserId) {
    shownAccount.current = app.authUserId;
    listShownFor.current = undefined;
    settingsShownFor.current = undefined;
  }
  // 알림·공유 링크로 연 공지(deepId)는 전체 목록을 기다리지 않고 바로 보여 준다.
  const firstListWait = !app.deepId && listShownFor.current !== app.authUserId && app.firstListPending();
  if (app.authReady && !firstListWait) listShownFor.current = app.authUserId;
  const onboarding = app.needsOnboarding();
  const onboardingLoaded = useScreenLoaded('onboarding', onboarding);
  const settingsLoaded = useScreenLoaded('settings', app.view === 'settings');
  useEffect(() => { warmScreens(app.view === 'settings'); }, []);
  const accountReady = app.authReady && app.accountDataLoaded && app.aiStateLoaded && app.profileStatus === 'ready' && !onboarding;
  // 계정 정보가 끝내 준비되지 않아도(프로필 조회가 멈춤 등) 업데이트 줄·알림 패널을 계속 막지 않는다(교차 리뷰 지적).
  const [accountWaitOver, setAccountWaitOver] = useState(false);
  useEffect(() => {
    setAccountWaitOver(false);
    if (!app.authUserId) return;
    const timer = window.setTimeout(() => setAccountWaitOver(true), ACCOUNT_WAIT_LIMIT_MS);
    return () => window.clearTimeout(timer);
  }, [app.authUserId]);
  const boardRequestNotice = useBoardRequestNotice(app, accountReady ? app.authUserId : null);

  // 선택, 검색, 창, 첫 설정 중에는 막대를 물리지 않는다. 탭·상세·거르기가 바뀌면 다시 보인다.
  useScrollBars(app.view === 'settings' || app.selecting || Boolean(app.query) || app.inboxOpen || onboarding,
    [app.view, app.sharedDetail, app.openedId, app.keyword, app.board, app.coopKind, app.clubKind, app.unreadOnly, app.graduationOnly].join('|'));

  useBottomBounce();

  if (!app.authReady) return <LoginStatus />;
  // 모집 공고만 올리러 온 사람에게는 첫 설정 대신 올리기 화면을 보인다. 뜻을 아직 옮기지 못한 첫 그림에는 첫 설정이 비치지 않게 한다.
  if (app.clubOnly && !app.gated) return <ClubOnlyScreen app={app} />;
  if (app.clubIntentWaiting()) return <LoginStatus />;
  if (onboarding && !onboardingLoaded && !app.gated) return <LoginStatus />;
  if (app.gated) return app.backupFeed ? <BackupNotices app={app} feed={app.backupFeed} /> : app.deepId ? <NoticePreview app={app} /> : <LoginScreen app={app} />;
  if ((app.awaitingProfile() || app.cachePending() || firstListWait) && app.view !== 'settings') return <LoginStatus />;
  // 계정마다 처음 설정 화면을 열 때는 필요한 정보와 화면 조각이 준비되기를 기다린다.
  if (app.view === 'settings' && settingsShownFor.current !== app.authUserId) {
    if (!settingsLoaded || (app.settingsSection !== 'explore' && app.settingsSection !== 'admin' && !app.settingsReady(true))) return <LoginStatus />;
    if (app.settingsSection !== 'admin' && app.settingsSection !== 'explore') settingsShownFor.current = app.authUserId;
  }
  // 첫 목록이 준비되기 전의 개수는 계정 정보가 오면 바뀌므로(판정 대기 공지가 빠진다) 보이지 않는다.
  const ready = app.userDataReady();
  const counts = Object.fromEntries(TABS.map((t) => [t.id, ready ? app.tabCount(t.id) : null]));
  const list = app.visible();
  const settings = app.view === 'settings';
  const settingsSection = settings ? app.settingsSection : null;
  const settingsPending = settings && settingsSection !== 'explore' && !app.settingsReady();
  const sidebarTab = settingsSection === 'explore' ? 'saved' : settings ? null : app.tab();
  const board = app.activeBoard();
  const keywordTotals = app.keywordTotals();
  const title = settings ? (adminLocked ? '' : settingsTitle()) : app.keyword ? app.keyword : TABS.find((t) => t.id === app.view)!.label;
  const shared = app.sharedDetail !== null;
  const usesDetailPane = app.usesDetailPane;
  const selected = settings || app.sharedFailure || !usesDetailPane ? undefined : list.find((n) => n.id === app.selectedId) ?? app.deepShown(app.selectedId) ?? (app.reloadNoticePending ? undefined : list[0]);
  app.shownId = selected?.id ?? null;
  const nothingToSift = savedNothing(app, list);
  const readingId = app.sharedDetail ?? app.openedId;
  const reading = !usesDetailPane && !settings
    ? list.find((n) => n.id === readingId) ?? app.deepShown(readingId) : undefined;
  if (app.reloadNoticePending && !selected && !reading) return <LoginStatus />;
  const missing = !settings && app.sharedFailure ? <SharedNoticeEmpty failed={app.sharedDetail === 'error'} onAction={app.closeSharedDetail} /> : null;
  const mobileReading = !usesDetailPane && (reading || missing);
  // 첫 로그인 설정 창이 떠 있는 동안 뒤쪽 화면은 비활성으로 두어 Tab 키 포커스와 화면 낭독기가 새지 않게 한다.
  const entryPanelsAllowed = !!app.authUserId && !onboarding && !settings && !mobileReading && !app.selecting;
  const noticeShown = entryPanelsAllowed && !app.policyDue() && !app.inboxOpen && !app.shortcutsOpen && !drawerOpen && boardRequestNotice.rows.length > 0;
  const entryPanelsBlocked = entryPanelsAllowed && (noticeShown || boardRequestNotice.pending || (!accountReady && !accountWaitOver && app.profileStatus !== 'unavailable'));
  // AI 키 안내 시트는 사용자가 직접 연 공지(휴대폰은 읽는 중, PC는 눌러 고른 공지)에서만 뜬다. 처음 자동으로 골라진 공지에서는 뜨지 않는다.
  const aiSheetNotice = usesDetailPane ? (app.selectedId ? selected : undefined) : reading;
  const noDetail = usesDetailPane && (!app.detailOpen || (!selected && !missing));
  const classes = [settings ? 'is-settings' : '', noDetail ? 'no-detail' : '', mobileReading ? 'is-reading' : ''].join(' ');
  // 1080px 이상에서는 목록·상세 두 칸, 설정이거나 상세를 닫았으면 한 칸이다.
  const oneColumn = settings || noDetail;
  const drawerMode = !(shared && usesDetailPane);

  return <>
    <div className="wco-bar" aria-hidden="true"><Brand />{APP_NAME}</div>
    <div className={`app ${DESKTOP_GRID} ${oneColumn ? '' : THREE_COLUMNS} ${shared && usesDetailPane ? SHARED_COLUMNS : drawerMode ? DRAWER_GRID : ''} ${classes}`} inert={onboarding}>
      {drawerMode && drawerOpen ? <button type="button" className="fixed inset-0 z-[5] hidden border-0 bg-black/30 min-[720px]:max-[1079px]:block" aria-label="메뉴 닫기" onClick={() => setDrawer(false)} /> : null}
      <NoticeSidebar tabs={app.shownTabs()} counts={counts} active={sidebarTab} onPick={(tab) => app.openTab(tab)} shortcuts drawer={drawerMode}
        // PC의 사이트 안내는 목록이 아니라 여기 한 번. 처음에는 가려져 있고 사이드바를 내리면 보인다.
        footer={beside ? <SiteNote links={['terms', 'privacy', 'contact']} className="list-end -mx-[6px] flex-none py-[12px] [&>div]:flex-nowrap [&>div]:gap-x-0 [&>div>*]:px-[3px] [&>div>*]:whitespace-nowrap"
          onContact={app.authUserId ? () => app.openFeedbackFromList() : undefined} /> : null}>
        {/* 키워드·게시판 묶음은 계정 정보(키워드, 구독)가 온 뒤 한 번에 그린다. 먼저 그리면 늦게 온 항목만큼 길어지며 아래가 밀린다. */}
        {/* 저장이 0건이면 키워드·게시판으로 거를 것도 없다(위 도구 줄과 같은 조건). 위의 탭과 아래 고정 단추는 자리가 그대로다. */}
        {ready && !nothingToSift ? <>
        <SideGroup app={app} id="keywords" title="관심 키워드" count={keywordTotals.total}>
          {app.keywords.map((word) => <SideItem key={word} label={word} count={keywordTotals.counts[word]}
            active={!settings && app.keyword === word} onClick={() => app.setKeyword(settings || app.keyword !== word ? word : null)}
            ariaLabel={`${word}, 공지 ${keywordTotals.counts[word]}건`} />)}
          <button type="button" className={`side-item add ${SIDE_ITEM} text-ink-3 ${SIDE_ITEM_IDLE}`} onClick={() => app.openSettings('keywords')}>{app.keywords.length ? '키워드 관리하기' : '키워드 추가하기'}</button>
        </SideGroup>
        {/* 현장실습은 출처가 톨게이트 하나라 기관 구분(대기업, 중소기업, 스타트업 등)으로 고른다. */}
        <SideGroup app={app} id="boards" title={app.tab() === 'intern' ? '인턴 공고 사이트' : app.tab() === 'coop' ? '기관 구분' : app.tab() === 'club' ? '분류' : '게시판'} count={app.tab() === 'coop' ? app.coopKinds().length : app.tab() === 'club' ? app.clubKinds().length : app.tabSources().length}>
          {boardChoices(app).map((b) => <SideItem key={b.id} label={b.label} count={null} active={!settings && activeChoice(app) === b.id}
            onClick={() => { pickChoice(app, b.id); if (settings) app.leaveSettings(); }} />)}
          {app.tab() === 'all' ? <button type="button" className={`side-item add ${SIDE_ITEM} text-ink-3 ${SIDE_ITEM_IDLE}`} onClick={() => app.openSettings('boards')}>게시판 더 고르기</button> : null}
          {app.tab() === 'club' && app.authUserId ? <button type="button" className={`side-item add ${SIDE_ITEM} text-ink-3 ${SIDE_ITEM_IDLE}`} onClick={() => app.openSettings('club')}>동아리·학회 설정</button> : null}
        </SideGroup>
        </> : null}
        <div className="side-foot mt-auto flex flex-col gap-[1px] pt-[12px]">
          <SideItem label="설정" count={null} active={settings && settingsSection !== 'explore' && settingsSection !== 'inbox'} onClick={app.openSettingsHome} />
        </div>
      </NoticeSidebar>

      <main className={`list-pane min-[720px]:relative min-[720px]:min-h-0 min-[720px]:overflow-y-auto min-[720px]:bg-surface min-[720px]:pb-[32px] min-[720px]:[notice-app:has(.update-bar)_&]:pb-[160px] ${app.selecting ? 'max-[719px]:pb-[calc(88px+env(safe-area-inset-bottom))]' : 'max-[719px]:pb-[calc(var(--tabbar-h)+24px+env(safe-area-inset-bottom))] max-[719px]:[notice-app:has(.update-bar):not(:has(.push-sheet,.install-banner))_&]:pb-[calc(var(--tabbar-h)+160px+env(safe-area-inset-bottom))] max-[719px]:[notice-app:has(.install-banner)_&]:pb-[calc(380px+env(safe-area-inset-bottom))] max-[719px]:[notice-app:has(.push-sheet)_&]:pb-[calc(300px+env(safe-area-inset-bottom))]'} ${noDetail ? '' : shared ? 'min-[720px]:border-r min-[720px]:border-line' : 'min-[1080px]:border-r min-[1080px]:border-line'}`}>
        {reading ? <ReadingView app={app} notice={reading} /> : null}
        {!usesDetailPane && missing ? <><ReadingHeader onBack={app.closeSharedDetail} />{missing}</> : null}
        {(!mobileReading || shared) ? <div className={mobileReading ? 'hidden' : 'contents'}>
          <div className="navigation-head contents">
            <header className={`${TOPBAR} ${settings ? TOPBAR_SETTINGS : `${TOPBAR_FEED} ${BAR_TOP}`}`}>
              {drawerMode ? <button type="button" className={`${HEADER_ICON_BUTTON} max-[719px]:hidden! min-[1080px]:hidden! -ml-[8px]`} aria-label="메뉴 열기" aria-expanded={drawerOpen} onClick={() => setDrawer(true)}><MenuIcon /></button> : null}
              {settings ? <button type="button" className={`${HEADER_ICON_BUTTON} narrow-only back -ml-[12px] min-[720px]:hidden!`} aria-label={app.settingsSection && !app.settingsLeavesDirectly ? '설정으로 돌아가기' : '설정 닫기'} onClick={app.backSettings}><Icon name="back" /></button> : null}
              {settings ? null : <Brand className="brand-mark narrow-only min-[720px]:hidden! mr-[8px] h-[36px] w-[36px] flex-none text-accent" />}
              <div className={TOPBAR_TEXT}>
                <h1 className={`${TOPBAR_H1} ${settings ? '' : 'max-[719px]:text-[24px] max-[719px]:leading-[32px] max-[719px]:font-bold'}`}>{title}</h1>
                {settings ? null : app.view === 'saved' && ready
                  ? <p className={`${UPDATED} text-ink-2`}>저장한 공지 {list.length}건</p>
                  : <UpdatedLine app={app} count={list.length} />}
              </div>
              {settings ? null : <>
                {nothingToSift ? null : <label className="search flex h-[44px] items-center gap-[8px] rounded-md bg-sunken px-[16px] text-ink-3 focus-within:outline-2 focus-within:outline-accent [&_.i]:size-[20px] [&_input]:h-full [&_input]:min-w-0 [&_input]:flex-1 [&_input]:border-0 [&_input]:bg-transparent [&_input]:text-ink [&_input]:[outline:0] [&_input]:placeholder:text-ink-3 wide-only max-[719px]:hidden min-[720px]:flex min-[720px]:h-[36px] min-[720px]:min-w-[120px] min-[720px]:w-[260px] min-[720px]:flex-[0_1_260px] min-[720px]:px-[12px] min-[720px]:py-0"><Icon name="search" />
                  <input type="search" placeholder={`${noticeWord(app)} 찾기`} autoComplete="off" aria-label={searchName(app)} aria-keyshortcuts="/" value={app.query}
                    onChange={(event) => { app.query = event.currentTarget.value; app.selectedReads = []; app.listChanged(); }} />
                  {app.query ? null : <Kbd keys={['/']} className="ml-auto" />}</label>}
                {app.detailOpen ? null : <button type="button" className={`${!selected ? 'invisible ' : ''}${HEADER_ICON_BUTTON} wide-only max-[719px]:hidden min-[720px]:flex`} aria-label="상세 칸 열기" title="상세 칸 열기"
                  onClick={() => app.setDetail(true)}><Icon name="panel" /></button>}
                <button type="button" className={HEADER_ICON_BUTTON} aria-label="공지 다시 가져오기" title="공지 다시 가져오기 (R)" aria-keyshortcuts="r"
                  disabled={app.loading} onClick={() => { void app.collectNow(); }}><Icon name="refresh" /></button>
                <ExploreButton app={app} />
                <InboxButton app={app} trigger={inboxTrigger} />
              </>}
              {settings ? null : <button type="button" className={`${HEADER_ICON_BUTTON} narrow-only min-[720px]:hidden!`} aria-label="설정" onClick={app.openSettingsHome}><GearIcon /></button>}
              {settings ? <button type="button" className={`${HEADER_ICON_BUTTON} wide-only min-[720px]:-mr-[11px] max-[719px]:hidden min-[720px]:flex`} aria-label={app.settingsSection && !app.settingsLeavesDirectly ? '설정으로 돌아가기' : '설정 닫기'} title={app.settingsSection && !app.settingsLeavesDirectly ? '설정으로 (Esc)' : '설정 닫기 (Esc)'}
                aria-keyshortcuts="Escape" onClick={app.backSettings}><Icon name="close" /></button> : null}
            </header>
          </div>

          {settings ? (!settingsPending || (app.authUserId && (!settingsSection || settingsSection === 'profile' || settingsSection === 'admin'))
            ? (settingsLoaded ? <platform-settings-screen model={settingsModel(app, settingsPending)} /> : null) : null) : <>
            <ListScreen>
            <StoppedNote app={app} />
            {nothingToSift ? null : <>
            <div className="tools narrow-only px-[var(--gutter)] pt-[4px] pb-0 min-[720px]:hidden!">
              <label className={SEARCH_BOX}><Icon name="search" />
                <input type="search" placeholder={`${noticeWord(app)} 찾기`} autoComplete="off" aria-label={searchName(app)} value={app.query}
                  onChange={(event) => { app.query = event.currentTarget.value; app.selectedReads = []; app.listChanged(); }} /></label>
              <div className={CHIPS} role="group" aria-label="관심 키워드">
                {app.keywords.length ? <button type="button" className={CHIP} aria-pressed={!app.keyword} onClick={() => app.setKeyword(null)}>모두</button> : null}
                {app.keywords.map((word) => <button type="button" className={CHIP} key={word} aria-pressed={app.keyword === word}
                  aria-label={`${word}, 공지 ${keywordTotals.counts[word]}건`}
                  onClick={() => app.setKeyword(app.keyword === word ? null : word)}>{word}{ready ? ` ${keywordTotals.counts[word]}` : ''}</button>)}
                <button type="button" className={CHIP_ADD} onClick={() => app.openSettings('keywords')}><Icon name="plus" />키워드 추가하기</button>
              </div>
            </div>
            <ViewFilters app={app} />
            </>}
            <div className="list" aria-live="polite" aria-busy={app.loading}><ListBody app={app} list={list} /></div>
            <ClubPostEnd app={app} list={list} />
            </ListScreen>
            <ListEnd app={app} list={list} />
          </>}
        </div> : null}
      </main>

      <DesktopDetail shown={usesDetailPane && !oneColumn} shared={shared} header={selected && !missing ? <>
        <button type="button" className={HEADER_ICON_BUTTON} aria-label="상세 칸 닫기" title="상세 칸 닫기 (Esc)" aria-keyshortcuts="Escape"
          onClick={shared ? app.closeSharedDetail : () => app.setDetail(false)}><Icon name="close" /></button>
        <div className="detail-actions flex min-w-0 gap-[8px]">
          <SaveButton app={app} notice={selected} />
          <ShareButton app={app} notice={selected} />
          <OpenActions app={app} notice={selected} wide />
        </div>
      </> : null}>
        {usesDetailPane ? missing : null}
        {selected ? <Detail app={app} notice={selected} /> : null}
      </DesktopDetail>
    </div>

    <nav className="tabbar glass fixed inset-x-0 bottom-0 z-[3] flex h-[calc(var(--tabbar-h)+env(safe-area-inset-bottom))] select-none border-t border-line pb-[env(safe-area-inset-bottom)] [-webkit-user-select:none] min-[720px]:hidden!" aria-label="보기" hidden={settings || Boolean(mobileReading) || app.selecting} inert={onboarding}>
      {app.shownTabs().map((t) => <button type="button" key={t.id} className="flex min-h-[44px] min-w-[44px] flex-1 flex-col items-center justify-center gap-[2px] border-0 bg-transparent text-[13px] leading-[18px] font-semibold text-ink-2 aria-[current=page]:font-bold aria-[current=page]:text-accent" aria-current={app.view === t.id ? 'page' : 'false'}
        onClick={() => app.openTab(t.id)}><Icon name={t.icon} /><span>{t.label}</span></button>)}
    </nav>
    {entryPanelsBlocked ? null : <UpdateBar />}
    {entryPanelsAllowed ? <BottomSheets app={app} blocked={entryPanelsBlocked || app.clubAskOpen || app.policyFirst()} /> : null}
    {!settings && !onboarding && !app.inboxOpen && !app.shortcutsOpen && !drawerOpen && !noticeShown && !app.selecting ? <AiKeySheet key={app.authUserId} app={app} listReady={ready && accountReady && !mobileReading} summaryEmpty={!!aiSheetNotice && !app.myInfo(aiSheetNotice)?.summary && app.summarizing !== aiSheetNotice.id} otherSheetOpen={() => app.policyFirst() || app.clubAskOpen || entryPanelsBlocked || app.pushStatus === 'checking' || (entryPanelsAllowed && (pushSheetShown(app, false) || installBannerWanted(app)))} /> : null}
    {noticeShown ? <BoardRequestNotice rows={boardRequestNotice.rows} onClose={boardRequestNotice.dismiss} /> : null}
    <PolicyAsk app={app} blocked={!entryPanelsAllowed || !!app.deepId || shared || app.linkedHold || app.inboxOpen || app.shortcutsOpen || drawerOpen || app.clubFormOpen || app.clubDir.detailId != null
      || (app.profileStatus !== 'ready' && app.profileStatus !== 'unavailable')} />
    <ClubAsk app={app} blocked={app.policyDue() || !canPostClub(app) || !entryPanelsAllowed || entryPanelsBlocked || noticeShown || app.inboxOpen || app.shortcutsOpen || drawerOpen || app.clubFormOpen} />
    {/* 토스트는 모든 화면 폭에서 아래 가운데(TDS Toast의 아래 위치: 동작 단추를 둘 수 있다). 휴대폰은 탭 바 위, 넓은 화면은 바닥에서 24px. */}
    <div className="toast fixed bottom-[calc(var(--tabbar-h)+16px+env(safe-area-inset-bottom))] left-1/2 min-[720px]:bottom-[24px] z-[4] w-max max-w-[calc(100%-32px)] [transform:translateX(-50%)] [animation:toast-rise_240ms_ease-out] motion-reduce:animate-none text-balance rounded-lg border border-line bg-toast px-[20px] py-[14px] text-[15px] leading-[22px] font-medium text-on-toast [box-shadow:var(--shadow-pop)]" role="status" hidden={!app.toast}>{app.toast}{app.toastLink ? <div className="toast-actions flex items-center justify-between gap-[12px]">
      <a className={`${TOAST_ACTION} underline`} href={app.toastLink} target={app.toastLink.startsWith('?') ? '_self' : '_blank'} rel="noopener noreferrer">{app.toastLinkLabel}</a>
      <button type="button" className={`${TOAST_ACTION} min-w-[44px] justify-center border-0 bg-transparent px-[4px] py-0`} onClick={() => { app.toast = ''; app.toastLink = null; }}>닫기</button></div> : null}</div>
    {app.inboxOpen && !settings && !mobileReading && !onboarding ? <OverlaySheet title="알림함" trigger={inboxTrigger} onClose={app.closeInbox}>
      <InboxPage overlay model={inboxModel(app, () => app.openSettings('notifications'))} />
    </OverlaySheet> : null}
    {app.clubDir.detailId != null ? <ClubDetailSheet app={app} /> : null}
    <ClubFormHost app={app} />
    {app.shortcutsOpen ? <ShortcutsDialog app={app} /> : null}
    {onboarding ? <Suspense fallback={null}><Onboarding app={app} /></Suspense> : null}
  </>;
}

/** 알림 패널이 먼저, 켜져 있거나 쉬는 중이면 설치 배너. 둘을 함께 보이지 않는다. */
function BottomSheets({ app, blocked }: { app: AppController; blocked: boolean }) {
  const [closed, setClosed] = useState(false);
  // 알림 상태를 확인하는 동안에는 둘 다 보류한다(설치 배너가 떴다가 알림 패널로 바뀌지 않게).
  if (blocked || app.pushStatus === 'checking') return null;
  return pushSheetShown(app, closed) ? <PushSheet app={app} onClose={() => setClosed(true)} /> : <InstallBanner app={app} />;
}

/** 원문 링크 글자. 현장실습은 톨게이트 로그인이 필요한 페이지라서 그 사실이 보이게 한다. */
const openLabel = (app: AppController, notice: Notice) => app.kindOf(notice) === 'coop' ? '톨게이트에서 신청하기' : '원문 열기';

/** 상세의 주 단추(모든 탭 같은 단추). 동아리·학회 글에 지원 링크가 있으면 "지원하기"로 그곳을, 없으면 원문을 연다. Enter도 같은 주소다.
 *  지원 링크가 있으면 그 앞에 보조 "원문 열기"를 나란히 둔다(주 단추가 맨 끝). */
function OpenActions({ app, notice, wide = false }: { app: AppController; notice: Notice; wide?: boolean }) {
  const club = app.kindOf(notice) === 'club';
  useEffect(() => { if (club) { app.loadClubMeta(notice); app.loadClubMine(); } }, [club, notice.id]);
  const kbd = wide ? <Kbd keys={['Enter']} className="ml-[8px] max-[1079px]:hidden" onSolid /> : null;
  const editing = '[.list-pane:has([data-qe-editing])_&]:bg-sunken [.list-pane:has([data-qe-editing])_&]:text-ink [.list-pane:has([data-qe-editing])_&]:active:bg-hover';
  const url = app.primaryUrl(notice);
  if (!url) return null;
  const apply = app.applyUrl(notice), origin = apply ? safeOriginUrl(notice.url) : null;
  return <>
    {origin ? <a className={GHOST_BUTTON} href={origin} target="_blank" rel="noopener noreferrer">{openLabel(app, notice)}</a> : null}
    <a className={wide ? SOLID_BUTTON : `${SOLID_BUTTON} ${editing}`} href={url} target="_blank" rel={club ? 'noopener noreferrer' : 'noopener'} aria-keyshortcuts={wide ? 'Enter' : undefined}>{apply ? '지원하기' : openLabel(app, notice)}{kbd}</a>
  </>;
}

const TOAST_ACTION = '[@media(hover:hover)]:hover:opacity-80 active:opacity-80 inline-flex min-h-[44px] items-center text-inherit [font:inherit]';
const boardChoices = (app: AppController) => app.tab() === 'coop'
  ? [{ id: 'all', label: '모든 기관' }, ...app.coopKinds().map((kind) => ({ id: kind, label: kind }))]
  : app.tab() === 'club'
    ? [{ id: 'all', label: '모든 분류' }, ...CLUB_KINDS.map((kind) => ({ id: kind.category, label: kind.label }))]
  : [{ id: 'all', label: app.tab() === 'intern' ? '모든 사이트' : '모든 게시판' },
    ...app.tabSources().map((s) => ({ id: s.id, label: boardName(s, s.id) }))];
const activeChoice = (app: AppController) => app.tab() === 'coop' ? app.activeCoopKind() : app.tab() === 'club' ? app.activeClubKind() : app.activeBoard();
const pickChoice = (app: AppController, id: string) => app.tab() === 'coop' ? app.setCoopKind(id) : app.tab() === 'club' ? app.setClubKind(id) : app.setBoard(id);

function exploreModel(app: AppController): ExploreModel {
  const status = app.exploreStatus();
  if (status === 'failed') return { status, retry: app.retryExplore };
  if (status === 'ready') return { status, summary: summarize(app.exploreItems()) };
  return { status };
}

function settingsModel(app: AppController, pending: boolean) {
  const profile = app.cachedSetting('profile');
  const ai = app.cachedSetting('ai');
  const canvas = app.cachedSetting('canvas');
  const devices = app.cachedSetting('devices');
  const calendar = app.cachedSetting('calendar');
  const subscriptions = app.cachedSetting('subscriptions');
  const keywords = app.cachedSetting('keywords');
  const push = app.pushStatus === 'checking' ? app.cachedSetting('push') : undefined;
  const byok = aiConnectModel(app);
  if (ai) {
    const checking = !app.aiStateLoaded;
    Object.assign(byok, { available: ai.available, loading: false, status: ai.status, backfill: ai.backfill, busy: checking || byok.busy });
    if (byok.ai) Object.assign(byok.ai, { keys: ai.keys, prefs: ai.prefs, gemini: !!ai.status && !ai.status.disabled, busy: checking || byok.ai.busy });
  }
  if (canvas !== undefined) byok.canvas = canvas;
  return {
    configured: !!authClient, userId: app.authUserId, email: app.authEmail, name: app.authName, avatar: app.authAvatar,
    authBusy: app.authBusy, authError: app.authError,
    signIn: () => { void app.signIn(); }, signOut: () => { void app.signOut(); },
    known: { ai: !!ai || app.aiKnown, canvas: canvas !== undefined || app.canvasKnown, calendar: !!calendar || app.calendarKnown },
    postClub: () => postClub(app),
    sendFeedback: (kind: FeedbackKind, body: string, email: string) => app.sendFeedback(kind, body, email),
    listBoardRequests: (userId: string) => app.listBoardRequests(userId),
    listMyFeedback: (userId: string) => app.listMyFeedback(userId),
    submitBoardRequest: (userId: string, name: string, url: string) => app.submitBoardRequest(userId, name, url),
    showToast: (message: string) => app.showToast(message),
    questionBlocks: app.questionBlocksModel(),
    isAdmin: app.isAdmin, adminChecked: app.adminChecked, onAdminDenied: app.denyAdmin, authClient,
    clubDirectory: app,
    pending, section: app.settingsSection, openSection: (section: string | null) => app.openSettingsSection(section),
    theme: app.theme, setTheme: (theme: 'auto' | 'light' | 'dark') => app.setTheme(theme),
    canInstall: !!app.install && !isStandalone(), manualInstall: ((mode) => (mode === 'prompt' || mode === 'none' ? null : mode))(installMode(navigator.userAgent, isStandalone(), !!app.install)), install: () => { void app.runInstall(); }, showShortcuts: () => { app.shortcutsOpen = true; },
    sources: app.sources.filter((source) => !source.external && !source.club).map((source) => ({ id: source.id, label: boardName(source, source.id), shared_board: source.shared_board })),
    boardOrder: { boards: applyBoardOrder(app.schoolSources(subscriptions), app.cachedSetting('boardOrder') ?? app.boardOrder).map((source) => ({ id: source.id, label: boardName(source, source.id) })),
      status: app.authUserId && app.boardOrderAccount ? app.boardOrderStatus : '' as const, move: (ids: string[]) => app.setBoardOrder(ids) },
    subscriptions: subscriptions ?? app.subscriptions, loading: app.subscriptionsLoading || (!!subscriptions && !app.subscriptionsError), error: app.subscriptionsError,
    toggle: (id: string, enabled: boolean) => { void app.toggleSubscription(id, enabled); },
    clubBoards: app.authUserId && app.sources.some((source) => source.club && source.id === 'club-campus')
      ? { campusNotify: app.subscriptions.includes('club-campus') && app.clubNotify['club-campus'] === true, federation: app.subscriptions.includes(CLUB_FEDERATION), hasFederation: app.sources.some((source) => source.id === CLUB_FEDERATION), federationNotify: app.clubNotify[CLUB_FEDERATION] === true,
        setCampusNotify: (enabled: boolean) => { void app.setClubNotify('club-campus', enabled); },
        setFederationNotify: (enabled: boolean) => { void app.setClubNotify(CLUB_FEDERATION, enabled); },
        setFederation: (enabled: boolean) => { void app.toggleSubscription(CLUB_FEDERATION, enabled); },
        followCount: app.clubDir.status === 'ready' ? app.clubDir.clubs.filter((row) => isFollowed(row, app.clubDir.follows)).length : app.clubFollowCount, loadFollowCount: () => { void app.loadClubFollowCount(); } } : undefined,
    retry: () => {
      if (app.authUserId) { app.subscriptionsLoading = true; app.subscriptionsError = ''; void app.refreshSubscriptions(app.authUserId, app.subscriptionsEpoch); }
    },
    keywords: keywords ?? app.keywords, keywordsPending: !!keywords && app.preferencesLoading, keywordNote: app.keywordNote,
    addKeyword: (word: string) => app.addKeyword(word), removeKeyword: (word: string) => app.removeKeyword(word),
    pushStatus: push ?? app.pushStatus, pushPending: !!push, pushError: app.pushError, pushRetry: app.pushRetry,
    enablePush: () => { void app.enablePush(); }, disablePush: () => { void app.disablePush(); }, sendPushReport: () => { void app.sendPushReport(); },
    profile: profile ?? app.profile, profileStatus: app.profileStatus, profileMessage: app.profileMessage, profileError: app.profileError, profileSaving: app.profileSaving,
    saveProfile: (profile: UserProfile) => { void app.saveProfile(profile); },
    byok,
    account: { busy: app.accountBusy, error: app.accountError, remove: () => { void app.deleteAccount(); } },
    devicesInfo: { devices: devices?.items ?? app.devices, loaded: !!devices || app.devicesLoaded,
      thisId: devices ? devices.thisId : app.thisDeviceId, summaryTime: devices ? devices.summaryTime : app.summaryTime,
      hasCanvasToken: !!byok.canvas, busy: !!devices || app.devicesBusy, error: app.devicesError, loadFailed: !devices && app.devicesLoadFailed,
      refresh: () => { void app.refreshDevices(); }, setMode: (mode: string) => { void app.setCanvasMode(mode as CanvasMode); }, setAlertAll: (enabled: boolean) => { void app.setDeviceAlertAll(enabled); }, questionReplies: app.questionReplies, setQuestionReplies: (enabled: boolean) => { void app.setQuestionReplies(enabled); }, notifyKinds: app.notifyKinds, showCoopKind: app.coopTabShown(), setNotifyKind: (kind: NotifyKind, enabled: boolean) => { void app.setNotifyKind(kind, enabled); }, teamActivity: app.teamActivity, setTeamActivity: (enabled: boolean) => { void app.setTeamActivity(enabled); }, remove: (id: string) => { void app.removeDevice(id); }, rename: (id: string, name: string) => app.renameDevice(id, name),
      setSummaryTime: (period: 'am' | 'pm', hour: number, minute: number) => { void app.setSummaryTime(period, hour, minute); } },
    explore: app.settingsSection === 'explore' ? exploreModel(app) : undefined,
    inbox: inboxModel(app, () => app.openSettingsSection('notifications')),
    calendar: { ...(calendar ?? { auto: app.calendarAuto, connected: !!app.calendarId, syncedAt: app.calendarSyncedAt }), busy: app.calendarBusy, fetching: !!calendar, message: app.calendarMessage, error: app.calendarError, savedCount: app.saved.length,
      connect: () => { void app.connectCalendar(); }, sync: () => { void app.syncCalendarNow(); }, disconnect: () => { void app.disconnectCalendar(); } },
  };
}

function inboxModel(app: AppController, goNotifications: () => void): InboxModel {
  return {
    items: app.inboxItems,
    pushOn: app.pushStatus === 'on',
    open: (item) => app.openInboxItem(item),
    remove: (id) => { void app.changeInbox({ kind: 'remove', ids: [id] }); },
    readAll: () => { void app.changeInbox({ kind: 'read-all' }); },
    clear: () => { void app.changeInbox({ kind: 'clear' }); },
    goNotifications,
  };
}

// 상단 바. 휴대폰은 위에 붙는 한 줄(홈 목록은 바탕과 같은 면에 선 없음), 720px부터는 64px 머리 줄이다.
export const TOPBAR_FEED = 'feed-topbar max-[719px]:gap-0 max-[719px]:border-b-0 max-[719px]:bg-bg max-[719px]:pt-[calc(8px_+_env(safe-area-inset-top))] max-[719px]:pr-[4px] max-[719px]:pb-[8px] max-[719px]:pl-[var(--gutter)] max-[719px]:[-webkit-backdrop-filter:none] max-[719px]:[backdrop-filter:none]';
// 휴대폰 목록에서 아래로 내리면 위 막대만 물러나고 조금 올리면 바로 나온다(scroll-bars.ts). 아래 탭 막대는 늘 눌 수 있게 둔다.
export const BAR_TOP = 'max-[719px]:transition-[translate,box-shadow] max-[719px]:duration-200 motion-reduce:transition-none! max-[719px]:has-[:focus-visible]:translate-y-0! max-[719px]:[html[data-bars=float]_&]:shadow-[0_1px_0_var(--line)] max-[719px]:[html[data-bars=hidden]_&]:-translate-y-full';
// 설정은 전체 폭을 쓰므로 닫기 단추는 머리 줄의 오른쪽 끝(내용 오른쪽 끝선)에 둔다.
const TOPBAR_SETTINGS = '';
export const TOPBAR_TEXT = 'topbar-text min-w-0 flex-1 min-[720px]:min-w-[88px]';
export const TOPBAR_H1 = 'min-[720px]:text-[21px] min-[720px]:leading-[28px]';
export const UPDATED = 'updated text-[13px] leading-[18px] tabular-nums min-[720px]:text-[12px] min-[720px]:leading-[16px]';

// 사이드바 묶음은 머리를 눌러 접고 편다. 접은 묶음은 기억한다(사용자 요청 2026-11-03).
export function SideGroup({ app, id, title, count, children }: { app: AppController; id: string; title: string; count?: number; children: ReactNode }) {
  const open = !app.collapsed.includes(id);
  return <>
    <button type="button" className="side-head mx-[12px] mt-[20px] mb-[4px] flex w-[calc(100%_-_24px)] cursor-pointer items-center justify-between border-0 bg-transparent px-0 py-[4px] text-left text-[13px] leading-[18px] font-semibold text-ink-2 [&:hover]:text-ink rounded-sm [@media(hover:hover)]:hover:bg-hover active:bg-hover" aria-expanded={open} aria-controls={`side-${id}`} onClick={() => {
      app.collapsed = open ? [...app.collapsed, id] : app.collapsed.filter((x) => x !== id);
      remember('side-collapsed', JSON.stringify(app.collapsed));
    }}><span>{title}{!open && count ? <span className="side-count ml-[6px] font-medium text-ink-3">{count}</span> : null}</span><span className={`side-chevron h-[8px] w-[8px] border-r-[1.5px] border-b-[1.5px] border-current ${open ? '[transform:rotate(45deg)_translateY(-2px)]' : '[transform:rotate(-45deg)]'}`} aria-hidden="true" /></button>
    <div className="side-group flex flex-col gap-[1px]" id={`side-${id}`} hidden={!open}>{children}</div>
  </>;
}

/** 인턴 공고·현장실습·동아리·학회 탭의 글은 '공고', 성대 공지와 저장 탭은 '공지'라고 부른다. */
/** 화면에 보이는 마감일 없는 동아리 글이 상시 모집인지 한 번 묻는다. */
function ClubAlways({ app, list }: { app: AppController; list: readonly Notice[] }) {
  const key = list.filter((notice) => !notice.deadline && app.kindOf(notice) === 'club').map((notice) => notice.id).join(' ');
  useEffect(() => { if (key) app.loadClubAlways(list); }, [key, app.authUserId]);
  return null;
}
// 글자만 둔 단추(사용자 지시): 줄 전체가 눌린다. 새 줄이 이 자리에 들어오므로 브라우저의 스크롤 고정 대상에서 뺀다.
export const MORE_ROWS = 'more-rows flex min-h-[52px] w-full cursor-pointer items-center justify-center border-0 border-t border-line bg-transparent px-[var(--gutter)] py-[4px] text-[15px] font-semibold text-ink-2 [@media(hover:hover)]:hover:bg-hover active:bg-hover focus-visible:outline-offset-[-2px] [overflow-anchor:none]';
/** 긴 동아리 목록 끝의 올리기 단추 면. */
const END_FACE = 'flex min-h-[44px] w-full max-w-[360px] items-center justify-center gap-[8px] rounded-md border border-line text-[15px] font-semibold text-ink [@media(hover:hover)]:group-hover:bg-hover group-active:bg-hover';
const SCOPE_LINE = 'flex min-h-[44px] items-center gap-[8px] px-[var(--gutter)] min-[720px]:px-[24px]';
const SCOPE_TEXT = 'min-w-0 text-[13px] leading-[18px] text-ink-2 tabular-nums';

const noticeWord = (app: AppController) => ['intern', 'coop', 'club'].includes(app.tab()) ? '공고' : '공지';
const searchName = (app: AppController) => noticeWord(app) === '공고' ? '공고 찾기' : '공지 검색';

// 목록 기준 시각과 AI 확인 상태를 함께 보여 주고 공간이 부족하면 줄을 바꾼다.
/** 이용량 제한으로 서버가 막힌 동안 로그인해 둔 사람에게 보이는 안내. */
function StoppedNote({ app }: { app: AppController }) {
  if (!app.authUserId || !restriction.blocked()) return null;
  return <section aria-label="서비스 상태" className="mx-[var(--gutter)] mt-[8px] rounded-md bg-sunken px-[16px] py-[12px] min-[720px]:mx-[24px]">
    <p className="m-0 text-[15px] leading-[22px] font-semibold text-ink break-keep">새 공지 수집, 저장, 알림이 잠시 중단됐습니다</p>
    <p className="m-0 mt-[2px] text-[14px] leading-[21px] text-ink-2 break-keep">데이터베이스(Supabase)의 한 달 이용량을 넘겼습니다. {reopenText(todayKst())}</p>
  </section>;
}

function UpdatedLine({ app, count }: { app: AppController; count?: number }) {
  const waiting = app.userDataReady() ? app.waitingCount() : 0;
  return <div className={`flex flex-wrap items-baseline gap-x-[2px] ${waiting ? 'max-[719px]:[&_.updated]:text-[12px]' : ''}`}><UpdatedTime app={app} count={count} />{waiting ? <p className={`${UPDATED} waiting text-ink-3`} role="status"><span aria-hidden="true" className="mr-[2px]">·</span>AI 확인 전 {waiting}건<span className="visually-hidden">의 {noticeWord(app)}는 아직 목록에 보이지 않습니다</span></p> : null}</div>;
}

function UpdatedTime({ app, count }: { app: AppController; count?: number }) {
  if ((app.loading && !app.generatedAt) || !app.listReady()) return <p className={`${UPDATED} text-ink-3`} role="status">공지를 불러오는 중</p>;
  if (!app.generatedAt) return <p className={`${UPDATED} text-ink-3`}>받은 시각을 알 수 없습니다</p>;
  const stale = Date.now() - Date.parse(app.generatedAt) > STALE_MS;
  const time = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(app.generatedAt));
  const total = count === undefined || !app.userDataReady() ? '' : `${count}건, `;
  // "확인 필요"(판정)와 겹치지 않게 수집 지연은 다른 말로 쓴다.
  return <p className={`${UPDATED} ${stale ? 'stale text-ink-2' : 'text-ink-3'}`}>{stale ? `수집 지연 · ${time}` : `${total}${time} 기준`}</p>;
}

/** 처음 불러오는 동안은 목록 자리를 비워 둔다. 기다린다는 말은 위의 기준 시각 줄 한 곳에만 있다(공지를 불러오고 있어요). */
const listPending = (app: AppController, list: Notice[]) => (app.loading && !app.notices.length && !list.length) || !app.listReady();

/** 저장이 정말 0건이면 거를 것이 없어 검색·키워드·거르기·선택·정렬·게시판을 숨긴다(거르기 결과 0은 아니다).
 *  저장을 다 읽기 전에는 숨기지 않는다(도구가 사라졌다 다시 생기지 않게). */
const savedNothing = (app: AppController, list: Notice[]) => app.view === 'saved' && !listPending(app, list) && app.userDataReady()
  && !app.selecting && !app.query && !app.keyword && app.savedNotices().length === 0;

/** 목록 화면. 휴대폰은 공지가 적어도 한 화면을 채워 사이트 안내가 더 내려야 보인다. */
export function ListScreen({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { enterList(ref.current); return leaveList; }, []);
  return <div ref={ref} className="list-screen max-[719px]:min-h-[calc(100svh-var(--tabbar-h)-env(safe-area-inset-bottom))]">{children}</div>;
}

/** 긴 동아리 목록 끝의 올리기. */
function ClubPostEnd({ app, list }: { app: AppController; list: Notice[] }) {
  // 글이 많아 위의 단추가 안 보일 때를 위해 둔다. 빈 목록에는 가운데에 올리기 단추가 있다.
  if (listPending(app, list) || !canPostClub(app) || app.selecting || list.length < CLUB_POST_END_FROM) return null;
  return <div className="club-post-end px-[var(--gutter)] pt-[16px] min-[720px]:px-[24px] [overflow-anchor:none]">
    <button type="button" className="group flex min-h-[44px] w-full items-center justify-center border-0 bg-transparent px-0 py-[4px]" onClick={() => app.openClubForm()}>
      <span className={END_FACE}><Icon name="write" />{CLUB_POST}</span></button>
  </div>;
}

/** 휴대폰 목록 탭의 맨 끝: 사이트 안내. 불러오는 동안은 넣지 않는다(뒤늦게 줄이 밀리지 않게). 링크는 더 보기에서 24px 넘게 떨어진다.
 *  아래 72px은 토스트 자리다: 끝까지 내리면 링크가 토스트 위로 올라온다. PC는 사이드바 아래에 있다. */
function ListEnd({ app, list }: { app: AppController; list: Notice[] }) {
  const beside = useSidebarShown();
  if (beside || listPending(app, list)) return null;
  return <SiteNote links={['terms', 'privacy', 'contact']} className="list-end px-[var(--gutter)] pt-[24px] pb-[72px] [overflow-anchor:none]"
    onContact={app.authUserId ? () => app.openFeedbackFromList() : undefined} />;
}

function ListBody({ app, list }: { app: AppController; list: Notice[] }) {
  if (listPending(app, list)) return null;
  if (app.failed && !app.notices.length) {
    return <Empty title="목록을 불러오지 못했습니다" body="공지 데이터를 연결하는 중입니다. 잠시 뒤 다시 확인해 주세요" action="다시 불러오기" onAction={() => { void app.refresh(); }} />;
  }
  if (!list.length) {
    // 동아리·학회는 목록이 비어도 올릴 수 있다. 기본 빈 화면은 그 단추를 가운데에 두고, 다른 빈 화면은 휴대폰에서 게시판 고르기 줄에 둔다(PC는 제목 줄).
    const emptyClub = emptyClubList(app, list);
    const picker = (app.tab() === 'all' && app.noBoards()) || savedNothing(app, list) ? null : <div className="group-head empty-head mx-[var(--gutter)] mt-[4px] mb-0 flex min-h-[44px] items-center justify-end min-[720px]:m-0 min-[720px]:min-h-0 min-[720px]:px-[24px] min-[720px]:py-[6px]">{canPostClub(app) && !emptyClub ? <ClubPostButton app={app} className="mr-auto" /> : <span></span>}<BoardSelect app={app} /></div>;
    const waiting = app.waitingCount();
    const word = noticeWord(app);
    const note = (() => {
      if (app.tab() === 'club' && app.federationOff()) return <Empty title="외부 연합 동아리는 꺼져 있습니다" body="켜면 연합 동아리 모집 글이 여기에 표시됩니다" action="설정에서 켜기" onAction={() => app.openSettings('club')} />;
      // 맞는 공고가 하나도 없으면 빈 화면에서 바로 전체로 간다.
      const others = app.internScope === 'matched' ? app.internOtherCount() : 0;
      if (others > 0) return <Empty title="맞는 공고가 없습니다" body={`AI가 안 맞는다고 본 ${others}건을 숨겼습니다`} action="전체 보기" onAction={() => app.setInternScope('all')} />;
      // 보여 줄 공지가 모두 AI 확인을 기다리는 중이면 빈 목록 문구 대신 그 사실을 말한다.
      if (waiting > 0 && !app.query && !app.keyword) return <Empty title={`AI가 ${word} ${waiting}건을 확인하는 중`} body="확인이 끝나면 여기에 표시됩니다" />;
      // 받을 게시판을 아직 안 골랐으면 첫 설정으로, 이미 마친 사람은 게시판 고르기로 이어 준다.
      if (app.tab() === 'all' && app.noBoards()) {
        return app.profile.onboardedAt
          ? <Empty title="받을 게시판이 없습니다" body="게시판을 고르면 새 공지가 여기에 표시됩니다" action="게시판 고르기" onAction={() => app.openSettings('boards')} />
          : <Empty title="아직 설정하지 않았습니다" body="첫 설정을 마치면 맞는 게시판이 켜집니다" />;
      }
      if (app.view === 'saved' && app.opportunityFilter !== 'all' && app.opportunitiesStatus === 'ready') return <Empty title="이 상태의 공지가 없습니다" body="다른 상태를 골라 보세요" action="전체 보기" onAction={() => { app.opportunityFilter = 'all'; app.listChanged(); }} />;
      if (app.query) return <Empty title={`'${app.query}'에 맞는 ${word}가 없습니다`} body="다른 단어로 찾아보세요" action="검색어 지우기" onAction={() => { app.query = ''; app.listChanged(); }} />;
      const nothingSaved = app.view === 'saved' && app.savedNotices().length === 0;
      if (app.keyword && app.unreadOnly) return <Empty title={`'${app.keyword}'에 맞는 읽지 않은 ${word}가 없습니다`} body={`읽지 않은 ${word}만 보기를 끄면 모든 ${word}를 볼 수 있습니다`} />;
      if (app.keyword) return <Empty title={`'${app.keyword}'에 맞는 ${word}가 아직 없습니다`} body="새 글이 오면 여기에 모입니다" />;
      if (!nothingSaved && app.tab() !== 'club' && app.graduationOnly && app.gradEnabled()) return <Empty title="인턴십 요건에 맞는 공고가 아직 없습니다" body="인턴십 충족만 보기를 끄면 모든 공고를 볼 수 있습니다" />;
      if (!nothingSaved && app.unreadOnly) return <Empty title={`읽지 않은 ${word}가 없습니다`} body={`읽지 않은 ${word}만 보기를 끄면 모든 ${word}를 볼 수 있습니다`} />;
      const [heading, body] = {
        all: ['이 게시판에 공지가 없습니다', '다른 게시판을 골라 보세요'],
        intern: ['이 사이트에 공고가 없습니다', '다른 사이트를 골라 보세요'],
        coop: ['지금 신청할 수 있는 현장실습이 없습니다', '새 공고가 올라오면 여기에 표시됩니다'],
        club: ['지금 모집 중인 동아리·학회가 없습니다', '새 모집 글이 올라오면 여기에 표시됩니다'],
        saved: ['저장한 공지가 없습니다', '공지를 열어 저장하면 여기에 모입니다'],
      }[app.tab()];
      return <Empty title={heading} body={body} {...(emptyClub ? { action: CLUB_POST, onAction: () => app.openClubForm() } : {})} />;
    })();
    return <>{picker}{note}</>;
  }
  if (app.reordering && app.view === 'saved') {
    const Loaded = loadedSavedReorder() as unknown as typeof SavedReorderScreen | null;
    return Loaded ? <Loaded app={app} list={list} /> : <Suspense fallback={null}><SavedReorderScreen app={app} list={list} /></Suspense>;
  }
  const today = todayKst();
  const groups = new Map<string, Notice[]>();
  const savedDay = new Map(app.saved.map((item) => [item.id, kstDateOf(item.saved_at)]));
  // 저장 탭의 마감 규칙: 마감이 지난 공지는 어느 정렬이든 맨 아래 '마감 지난 글'로 모은다(다른 탭의 마감순과 같은 이름).
  // 다만 지원함·결과 나옴은 마감 뒤에도 이어지는 일이라 그대로 둔다(마감순에서는 '지원 진행 중').
  const saved = app.view === 'saved';
  const tracking = (notice: Notice) => saved && (recruitmentClosed(notice.title) || (notice.deadline != null && deadlinePassed(notice.deadline))) && ['applied', 'result'].includes(app.statusOf(notice) ?? '');
  for (const notice of list) {
    const closed = (recruitmentClosed(notice.title) || (notice.deadline != null && deadlinePassed(notice.deadline))) && !tracking(notice);
    const key = saved && closed ? '마감 지난 글'
      : app.sortFor(app.tab()) === 'deadline'
      ? tracking(notice) ? '지원 진행 중' : closed ? '마감 지난 글' : !notice.deadline ? '마감일 미정' : deadlineGroup(notice.deadline, today)
      : saved ? (app.sortFor('saved') === 'latest' ? postedGroup(savedDay.get(notice.id) ?? notice.posted_on, today) : '저장한 공지') : postedGroup(notice.posted_on, today);
    const group = groups.get(key);
    if (group) group.push(notice); else groups.set(key, [notice]);
  }
  const closedGroup = groups.get('마감 지난 글');
  if (closedGroup) { groups.delete('마감 지난 글'); groups.set('마감 지난 글', closedGroup); }
  // 화면에 그리는 순서대로 자른다(날짜 묶음을 먼저 만들어야 더 보기가 위에 줄을 끼워 넣지 않는다).
  const ordered = [...groups.values()].flat();
  const end = app.listEnd(ordered.map((notice) => notice.id));
  let left = end;
  const drawn: [string, Notice[]][] = [];
  for (const [heading, items] of groups) {
    if (!left) break;
    drawn.push([heading, items.length > left ? items.slice(0, left) : items]);
    left -= Math.min(left, items.length);
  }
  return <>{drawn.map(([heading, items], index) => <section className={`group ${index > 0 ? 'mt-[20px] min-[720px]:mt-[8px]' : ''}`} aria-label={heading} key={heading}>
    <div className={`group-head [&>.board-picker]:ml-auto mx-[var(--gutter)] mt-[4px] mb-0 flex min-h-[44px] items-center justify-between min-[720px]:m-0 min-[720px]:min-h-0 min-[720px]:px-[24px] min-[720px]:py-[6px] ${app.view === 'saved' && heading === '저장한 공지' && (index > 0 || app.reordering) ? 'max-[719px]:hidden!' : ''}`}><h2 className={`shrink-0 text-[13px] leading-[18px] font-semibold text-ink-3 min-[720px]:text-[12px] min-[720px]:leading-[16px] ${app.view === 'saved' && heading === '저장한 공지' ? 'visually-hidden' : ''}`}>{heading}</h2>{index === 0 && !app.selecting && !app.reordering ? <BoardSelect app={app} /> : null}</div>
    {index === 0 && app.view === 'saved' && app.savedNotices().length >= 2 && app.savedFilterOn() ? <p id="reorder-why" className={`${NOTE_TEXT} mx-[var(--gutter)] mb-[8px] min-[720px]:mx-0 min-[720px]:px-[24px]`}>전체 보기에서 순서를 바꿀 수 있습니다</p> : null}
    <ClubAlways app={app} list={list} />
    <notice-rows-screen model={{
      rows: items.map((notice) => {
        const ai = app.judgement(notice)?.ai ?? null;
        const grad = app.gradPartsFor(notice, ai?.verdict);
        const interests = app.shownInterests(notice, grad.length > 0);
        const cached = app.summaries.get(notice.id);
        const rowNotice = withMyDeadline(notice, cached && cached !== 'loading' ? cached : null);
        // 현장실습 탭에서는 모든 줄의 출처가 탭 이름과 같아 알려 주는 게 없으므로 보이지 않는다(저장 탭에서는 보인다).
        const source = app.tab() === 'coop' ? '' : app.placeName(notice);
        const category = app.placeCategory(notice), always = app.isAlwaysOpen(notice);
        return { notice: rowNotice, source, category, always,
          read: app.isRead(notice), saved: app.isSaved(notice), current: app.sharedDetail === notice.id || (app.isWide && app.detailOpen && app.shownId === notice.id),
          selected: app.selectedReads.includes(notice.id), dim: ai?.verdict === 'not_relevant' && !interests.length,
          status: app.view === 'saved' ? app.statusOf(notice) : undefined,
          interests, ai, rule: app.judgement(notice)?.rule_name ?? null, grad, pending: !ai && !interests.length && !grad.length && app.judgePending(notice) };
      }),
      today, selecting: app.selecting, savedView: app.view === 'saved',
      open: (event: MouseEvent, notice: Notice) => app.onRow(event, notice),
      toggleSelection: (id: string) => app.toggleReadSelection(id),
      target: app.pendingRow,
      reached: () => { app.pendingRow = null; },
    }} />
  </section>)}
    {end < ordered.length ? <button type="button" className={MORE_ROWS} onClick={(event) => app.showMoreRows(end, ordered[end].id, event.nativeEvent)}>더 보기</button> : null}
    {/* 토스트가 끝의 단추를 덮지 않는 자리는 아래 사이트 안내(ListEnd)가 만든다.
        마지막 한 줄만 남았던 펼치기는 새 줄이 단추보다 낮아, 스크롤이 당겨지지 않게 그때만 단추 높이를 비운다. */}
    {pagedTab(app.tab()) && ordered.length > PAGE_ROWS && end === ordered.length && ordered.length % PAGE_ROWS === 1 ? <div className="end-room h-[60px] [overflow-anchor:none]" aria-hidden="true" /> : null}
  </>;
}

function ViewFilters({ app }: { app: AppController }) {
  const list = app.visible();
  const clubView = !!app.authUserId && app.tab() === 'club';
  // 동아리 글을 처음 볼 때 내가 올린 글을 알아 둔다(올린 글은 목록의 확인 대기에서 빼고 상세에 내리기를 둔다).
  useEffect(() => { if (clubView) app.loadClubMine(); }, [clubView, app.authUserId]);
  const allBox = useRef<HTMLInputElement>(null);
  const selected = new Set(app.selectedReads);
  const selectedVisible = list.filter((notice) => selected.has(notice.id));
  const everyone = list.length > 0 && selectedVisible.length === list.length;
  const some = selectedVisible.length > 0 && selectedVisible.length < list.length;
  // indeterminate는 속성이 아니라 프로퍼티라 반영 뒤에 직접 넣는다.
  useEffect(() => { if (allBox.current) allBox.current.indeterminate = some; });
  if (app.selecting) {
    const selectedUnread = selectedVisible.filter((notice) => !app.isRead(notice)).length;
    const selectedRead = selectedVisible.length - selectedUnread;
    const count = selectedVisible.length;
    return <div className="view-options select-options flex items-center justify-between gap-x-[4px] px-[var(--gutter)] min-[720px]:px-[24px] min-[720px]:bg-surface min-[720px]:sticky min-[720px]:top-[var(--head-h)] min-[720px]:z-[2] flex-wrap gap-y-[8px] min-h-[48px] py-[4px] max-[719px]:min-h-[44px] max-[719px]:py-0 min-[720px]:pt-[4px] min-[720px]:pb-0" role="group" aria-label="공지 선택">
      <label className={`select-all order-1 inline-flex min-h-[44px] cursor-pointer items-center gap-[8px] text-[14px] font-medium ${count ? 'text-ink' : 'text-ink-2'}`}><input className={CHECKBOX} type="checkbox" ref={allBox} checked={everyone} disabled={!list.length}
        onChange={(event) => { app.selectedReads = event.currentTarget.checked ? list.map((notice) => notice.id) : []; }} />
        <span aria-live="polite">{count ? `${count}건 선택됨` : app.listCut(list.length) ? `전체 ${list.length}건 선택` : '전체 선택'}</span>
</label>
      <button type="button" className={`${SELECT_BAR_TEXT} order-2 ml-auto min-[720px]:ml-0 min-[720px]:order-3 min-[720px]:ml-[4px]`} onClick={() => app.closeSelection()}><Icon name="close" />선택 끝내기</button>
      <div className={`order-3 flex gap-[8px] min-[720px]:gap-[4px] min-[720px]:order-2 min-[720px]:ml-auto ${count ? '' : 'max-[719px]:hidden'} max-[719px]:fixed max-[719px]:inset-x-0 max-[719px]:bottom-0 max-[719px]:pb-[calc(16px+env(safe-area-inset-bottom))] max-[719px]:z-[3] max-[719px]:bg-[var(--glass)] max-[719px]:backdrop-blur-[20px] max-[719px]:backdrop-saturate-[1.6] max-[719px]:border-t max-[719px]:border-line max-[719px]:px-[var(--gutter)] max-[719px]:pt-[8px] min-[720px]:order-2 min-[720px]:ml-auto`}>
        <button type="button" className={SELECT_BAR_GHOST} disabled={!selectedUnread}
          aria-label={`선택한 읽지 않은 공지 ${selectedUnread}건 읽음으로 표시`}
          onClick={() => app.markSelectedRead(true)}><Icon name="mail-open" />읽음으로 표시</button>
        <button type="button" className={SELECT_BAR_GHOST} disabled={!selectedRead}
          aria-label={`선택한 읽은 공지 ${selectedRead}건 읽지 않음으로 표시`}
          onClick={() => app.markSelectedRead(false)}><Icon name="mail" />읽지 않음으로 표시</button>
      </div>
      <div className="order-4"><SortSelect app={app} /></div>
    </div>;
  }
  const select = <button type="button" className={`read-all ${OPTION_ACTION}`} disabled={!list.length}
    onClick={(event) => {
      app.selecting = true; app.selectedReads = [];
      if (event.detail === 0) void app.updateComplete.then(() => document.querySelector<HTMLInputElement>('.select-all input')?.focus({ preventScroll: true }));
    }}><Icon name="select-list" />선택</button>;
  // 저장 탭도 다른 탭과 같은 옵션 줄이다: 왼쪽 거르기(읽지 않은 공지만·인턴십 충족만), 오른쪽 선택·정렬.
  // 저장 탭에만 진행 상태 거르기가 거르기 묶음 끝에 더해지고, 순서 바꾸기 중에는 선택 대신 완료가 나온다.
  const saved = app.view === 'saved';
  const frozen = saved && app.reordering;
  const club = app.tab() === 'club';
  // 인턴 공고에서 AI가 안 맞는다고 본 공고가 있을 때만. 맞는 공고가 0건이면 빈 화면의 단추가 같은 일을 한다.
  const others = app.internOtherCount();
  const matched = app.internScope === 'matched';
  // 좁은 휴대폰에서 인턴십 충족 거르기까지 있으면 한 줄에 다 안 들어가 글자를 줄인다.
  const tight = app.gradEnabled() && !club;
  const scopeButton = others && (!matched || list.length) ? <button type="button" className={`intern-scope ${OPTION_ACTION}`}
    onClick={() => app.setInternScope(matched ? 'all' : 'matched')} aria-label={matched ? '전체 보기' : '맞는 공고만'}><Icon name="list-filter" />{tight
      ? <><span className="min-[440px]:hidden">{matched ? '전체' : '맞춤'}</span><span className="max-[439px]:hidden">{matched ? '전체 보기' : '맞는 공고만'}</span></>
      : matched ? '전체 보기' : '맞는 공고만'}</button> : null;
  const unreadWide = `읽지 않은 ${noticeWord(app)}만`;
  const toggle = (label: string, narrow: string, wide: string, pressed: boolean, onClick: () => void) => <button type="button" className={`${VIEW_TOGGLE} disabled:text-ink-3`} aria-label={label} aria-pressed={pressed} disabled={frozen} onClick={onClick}>
    <span className={FILTER_CHECK} aria-hidden="true"></span><span aria-hidden="true" className="min-[520px]:hidden">{narrow}</span><span aria-hidden="true" className="max-[519px]:hidden">{wide}</span></button>;
  return <>
    <div className={`view-options ${saved ? 'saved-options ' : ''}${VIEW_ROW} justify-between`} role="group" aria-label="공지 보기 조건">
      {/* 두 조건이 다 있어도 선택·정렬과 한 줄에 둔다. 520px 미만에서는 조건 이름을 줄여 한 줄에 들어가게 하고, 그래도 모자라는 아주 좁은 폭에서만 다음 줄로 간다. */}
      <div className={`view-filters flex min-w-0 flex-wrap items-center gap-x-[4px] max-[399px]:gap-x-0 gap-y-0 min-[520px]:gap-x-[12px]`}>
        {toggle(unreadWide, '안 읽음', unreadWide, app.unreadOnly, () => { app.unreadOnly = !app.unreadOnly; app.listChanged(); remember('view-unread', app.unreadOnly ? '1' : '0'); })}
        {app.gradEnabled() && !club ? toggle('인턴십 충족만', others ? '충족만' : '인턴십 충족', '인턴십 충족만', app.graduationOnly, () => { app.graduationOnly = !app.graduationOnly; app.listChanged(); remember('view-grad', app.graduationOnly ? '1' : '0'); }) : null}
        {saved ? <StatusSelect app={app} /> : null}
      </div>
      <div className={VIEW_ACTIONS}>
        {/* 빈 동아리 목록은 가운데 단추가 같은 일을 해서 여기에는 두지 않는다. */}
        {canPostClub(app) && !emptyClubList(app, list) ? <>
          <ClubPostButton app={app} />
          {/* PC는 선택 옆의 도구 줄 단추다(아이콘+글자, 선택과 같은 무게). */}
          <button type="button" className={`${OPTION_ACTION} wide-only max-[719px]:hidden`} onClick={() => app.openClubForm()}><Icon name="write" />{CLUB_POST}</button>
        </> : null}
        {scopeButton}
        {frozen ? <button type="button" className={`${OPTION_ACTION} font-semibold! text-ink!`} onClick={() => { app.reordering = false; }}>완료</button> : select}
        <SortSelect app={app} />
      </div>
    </div>
  </>;
}

const CLUB_POST = '모집 공고 올리기';

/** 설정의 "모집 공고 올리기". 로그인 전이면 로그인한 뒤 올리기로 이어진다. */
function postClub(app: AppController): void {
  if (app.authUserId) app.openClubForm(); else void app.signIn(true);
}
/** 글이 이만큼이면 첫 화면을 지나 위의 올리기 단추가 안 보일 수 있다. */
const CLUB_POST_END_FROM = 9;
/** 아무것도 걸러 내지 않았는데 동아리 글이 없는 상태. 가운데에 올리기 단추가 있다. */
function emptyClubList(app: AppController, list: Notice[]): boolean {
  return !list.length && !listPending(app, list) && canPostClub(app) && !app.federationOff() && app.waitingCount() === 0 && !app.query && !app.keyword && !app.unreadOnly;
}
/** 휴대폰의 올리기 단추: 더 보기와 같은 계열의 옅은 면에 기본 글자색. 눌리는 높이는 44px, 면은 36px. */
function ClubPostButton({ app, className = '' }: { app: AppController; className?: string }) {
  // 400px보다 좁으면 거르기 줄이 두 줄이 되어 "모집"을 감춘다(낭독 이름은 같다).
  return <button type="button" aria-label={CLUB_POST} className={`club-post group inline-flex min-h-[44px] flex-none items-center border-0 bg-transparent p-0 min-[720px]:hidden! ${className}`} onClick={() => app.openClubForm()}>
    <span className="inline-flex items-center gap-[6px] rounded-[var(--r-md)] px-[4px] text-[14px] font-medium whitespace-nowrap text-ink-2 [@media(hover:hover)]:group-hover:bg-hover group-active:bg-hover [&_.i]:size-[18px]"><Icon name="write" /><span><span className="max-[399px]:hidden">모집 </span>공고 올리기</span></span>
  </button>;
}
/** 로그인한 사람은 누구나 올릴 수 있다. 버튼은 동아리·학회 탭에만 둔다. */
const canPostClub = (app: AppController) => !!app.authUserId && app.view !== 'settings' && app.tab() === 'club';
const OPTION_ACTION = `select-trigger ${OPTION_HOVER} -mx-[4px] inline-flex min-h-[44px] min-w-[44px] items-center gap-[6px] border-0 bg-transparent px-[8px] py-0 text-[14px] font-medium whitespace-nowrap text-ink-2 disabled:text-ink-3 [&_.i]:size-[18px]`;
const VIEW_ROW = 'flex flex-wrap items-center gap-[8px] max-[399px]:gap-x-0 px-[var(--gutter)] min-[720px]:px-[24px] min-[720px]:pt-[4px] min-[720px]:pb-0';
const VIEW_ACTIONS = 'view-actions ml-auto flex items-center gap-[4px] max-[399px]:gap-0';
const VIEW_TOGGLE = `view-toggle ${OPTION_HOVER} group -ml-[8px] inline-flex min-h-[44px] items-center gap-[8px] border-0 bg-transparent py-0 pr-[8px] pl-[8px] max-[399px]:gap-[4px] max-[399px]:pr-[2px] text-[14px] font-medium text-ink-2 aria-pressed:font-semibold aria-pressed:text-ink`;
// 체크 표시(::after의 마스크)는 base.css의 .check-mark가 맡는다.
const FILTER_CHECK = 'filter-check check-mark relative size-[18px] flex-none rounded-sm border-[1.5px] border-ink-3 group-aria-pressed:border-ink group-aria-pressed:bg-ink';


function SortSelect({ app }: { app: AppController }) {
  const sort = app.sortFor(app.tab());
  const options = [{ id: 'latest', label: app.view === 'saved' ? '저장한 순' : '최신순' }, { id: 'deadline', label: '마감순' },
    ...(app.view === 'saved' && app.savedOrder.length ? [{ id: 'custom', label: '내가 정한 순' } as const] : [])] as { id: 'latest' | 'deadline' | 'custom'; label: string }[];
  const label = options.find((option) => option.id === sort)?.label ?? options[0].label;
  return <div className="sort-picker relative flex-none">
    <button type="button" className={`sort-trigger ${MENU_TRIGGER} font-medium disabled:text-ink-3`} aria-label={`정렬: ${label}`} disabled={app.reordering}
      aria-expanded={app.sortMenuOpen} aria-controls="sort-options" onClick={() => {
        app.sortMenuOpen = !app.sortMenuOpen;
        if (app.sortMenuOpen) void app.updateComplete.then(() => document.querySelector<HTMLButtonElement>('.sort-option[aria-pressed="true"]')?.focus());
      }}>{label}<span className={MENU_CHEVRON} aria-hidden="true" /></button>
    {app.sortMenuOpen ? <div id="sort-options" className={`sort-options ${MENU_OPTIONS} min-w-[140px]`} role="group" aria-label="정렬 선택"
      onKeyDown={(event) => moveFocus(event, '.sort-option')}
      onBlur={(event) => { if (!event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) app.sortMenuOpen = false; }}>
      {options.map((option) => <button type="button" className={`sort-option ${MENU_OPTION}`} key={option.id} aria-pressed={sort === option.id}
        onClick={() => {
          if (app.view === 'saved') app.savedSort = option.id;
          else if (option.id === 'custom') return;
          else if (app.view === 'intern') app.internSort = option.id;
          else if (app.view === 'coop') app.coopSort = option.id;
          else if (app.view === 'club') app.clubSort = option.id;
          else app.sort = option.id;
          remember(app.view === 'saved' ? 'saved-sort' : app.view === 'intern' ? 'intern-sort' : app.view === 'coop' ? 'coop-sort' : app.view === 'club' ? 'club-post-sort' : 'notice-sort', option.id);
          app.listChanged();
          app.sortMenuOpen = false;
          history.replaceState(null, '', `${location.pathname}?tab=${app.tab()}&sort=${option.id === 'custom' ? 'latest' : option.id}`);
          void app.updateComplete.then(() => document.querySelector<HTMLButtonElement>('.sort-trigger')?.focus());
        }}><span>{option.label}</span>{sort === option.id ? <span className={MENU_CHECK} aria-hidden="true" /> : null}</button>)}
      {app.view === 'saved' && app.savedNotices().length >= 2 ? <button type="button" className={`sort-option reorder-option ${MENU_OPTION} mt-[4px] border-t border-line disabled:text-ink-3`} disabled={!app.canReorderSaved()} aria-describedby={app.canReorderSaved() ? undefined : 'reorder-why'}
        onClick={() => { app.sortMenuOpen = false; app.startReordering(); }}><span>순서 바꾸기</span></button> : null}
    </div> : null}
  </div>;
}

/** 저장 목록의 진행 상태 거르기. 정렬과 같은 옵션 줄 메뉴다. 상태가 두 종류 이상일 때만 나오고, 메뉴에는 공지가 있는 상태만 개수와 함께 나열한다. */
function StatusSelect({ app }: { app: AppController }) {
  if (app.opportunitiesStatus !== 'ready') return null;
  const counts = app.savedStatusCounts();
  const filter = app.opportunityFilter;
  const present = OPPORTUNITY_STATUSES.filter((status) => (counts.get(status) ?? 0) > 0);
  if (present.length < 2 && filter === 'all') return null;
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  // 거르는 중에 그 상태의 공지가 0이 돼도 선택된 항목은 남겨 둔다(눌러서 전체로 돌아갈 수 있게).
  const items: { id: 'all' | OpportunityStatus; label: string; count: number }[] = [{ id: 'all', label: '전체', count: total },
    ...OPPORTUNITY_STATUSES.filter((status) => (counts.get(status) ?? 0) > 0 || status === filter).map((status) => ({ id: status, label: OPPORTUNITY_LABELS[status], count: counts.get(status) ?? 0 }))];
  const label = filter === 'all' ? '전체' : OPPORTUNITY_LABELS[filter];
  const pick = (id: 'all' | OpportunityStatus) => {
    app.opportunityFilter = id; app.statusMenuOpen = false; app.listChanged();
    void app.updateComplete.then(() => document.querySelector<HTMLButtonElement>('.status-trigger')?.focus());
  };
  return <div className="status-picker relative flex-none">
    <button type="button" className={`status-trigger ${MENU_TRIGGER} ${filter === 'all' ? 'font-medium' : 'font-semibold text-accent!'} disabled:text-ink-3`} aria-label={`진행 상태: ${label}`} disabled={app.reordering}
      aria-expanded={app.statusMenuOpen} aria-controls="status-options" onClick={() => {
        app.statusMenuOpen = !app.statusMenuOpen;
        if (app.statusMenuOpen) void app.updateComplete.then(() => document.querySelector<HTMLButtonElement>('.status-option[aria-pressed="true"]')?.focus());
      }}>{filter === 'all' ? '진행 상태' : label}<span className={MENU_CHEVRON} aria-hidden="true" /></button>
    {app.statusMenuOpen ? <div id="status-options" className={`status-options ${MENU_OPTIONS} right-auto! left-0! min-w-[180px]`} role="group" aria-label="진행 상태 선택"
      onKeyDown={(event) => moveFocus(event, '.status-option')}
      onBlur={(event) => { if (!event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) app.statusMenuOpen = false; }}>
      {items.map((item) => <button type="button" className={`status-option ${MENU_OPTION}`} key={item.id} aria-pressed={filter === item.id} onClick={() => pick(item.id)}>
        <span className="flex items-center gap-[8px]">{filter === item.id ? <span className={MENU_CHECK} aria-hidden="true" /> : <span className="w-[10px]" aria-hidden="true" />}{item.label}</span>
        <span className="tabular-nums text-ink-3">{item.count}</span></button>)}
    </div> : null}
  </div>;
}

/** `toolbar`: 저장 탭 휴대폰의 옵션 줄 왼쪽에 놓는 모양(MenuSelect). */
function BoardSelect({ app, toolbar = false }: { app: AppController; toolbar?: boolean }) {
  const boards = boardChoices(app);
  const value = boards.some((b) => b.id === activeChoice(app)) ? activeChoice(app) : boards[0].id;
  const aria = app.tab() === 'coop' ? '기관 구분' : app.tab() === 'club' ? '분류' : '게시판';
  return <MenuSelect label={aria} options={boards} value={value} toolbar={toolbar} open={app.boardMenuOpen} setOpen={(open) => { app.boardMenuOpen = open; }}
    settled={() => app.updateComplete} onPick={(id) => pickChoice(app, id)}
    footer={app.tab() === 'all' ? <button type="button" className={`board-more ${MENU_OPTION}`} onClick={() => app.openSettings('boards')}><span>게시판 더 고르기</span></button>
      : app.tab() === 'club' && app.authUserId ? <button type="button" className={`board-more ${MENU_OPTION}`} onClick={() => app.openSettings('club')}><span>동아리·학회 설정</span></button> : null} />;
}

function Detail({ app, notice }: { app: AppController; notice: Notice }) {
  const judgement = app.judgement(notice);
  app.autoSummary(notice);
  const mine = app.myInfo(notice);
  const body = app.body(notice);
  const translation = app.detailTranslation(notice, body);
  const shownBody = body && body !== 'loading' && translation ? { ...body, translation } : body;
  const gradDetail = app.gradPartsFor(notice, app.detailAi(notice)?.verdict);
  const hasGrad = gradDetail.length > 0;
  const interests = [...new Set([...app.shownInterests(notice, hasGrad), ...bodyInterests(app.keywords, body, keywordMatches).filter((word) => app.shownInterests(notice, hasGrad).includes(word) || !app.isExternal(notice) || !/^(인턴|인턴십|인턴쉽|intern|internship)$/i.test(word))])];
  const translatedTitle = translation?.title ?? app.myTranslations.get(notice.id)?.title;
  const shown = withMyDeadline(translatedTitle ? { ...notice, title_ko: translatedTitle } : notice, mine);
  return <notice-detail-screen key={app.authUserId} aria-busy={body === 'loading'} model={{
    // 같은 공지 묶음은 글마다 따로 저장되므로, 겹쳐 세지 않게 가장 큰 수를 보인다.
    saveCount: Math.max(...[notice, ...app.mates(notice.id)].map((member) => app.saveCounts.get(member.id) ?? 0)) || undefined,
    notice: shown, source: app.placeName(notice), category: app.placeCategory(shown),
    subscription: app.showsShareSubscription(notice) ? { pending: app.subscriptionsLoading, onSubscribe: () => { void app.subscribeFromShare(notice); } } : undefined,
    today: todayKst(), body: shownBody, mySummary: mine?.summary ?? null,
    aiHint: app.aiHintShown() ? { connect: () => app.openSettings('keys') } : undefined, summarizing: app.summarizing === notice.id, interests,
    ai: app.detailAi(notice), rule: judgement?.rule_name ?? null, notified: !!judgement?.notified,
    coop: app.kindOf(notice) === 'coop',
    club: app.kindOf(notice) === 'club' ? (() => { const meta = app.clubMeta.get(notice.id), ready = meta && meta !== 'loading' ? meta : null; return { alwaysOpen: !!ready && ready.always,       status: ready?.status ?? null, instagram: ready?.instagram ?? null,
      operator: ready && ready.official === true && ready.clubId != null && app.clubDir.opClubs.has(ready.clubId) ? { needsConfirm: ready.needsConfirm === true && ready.status !== 'closed',
        onClose: () => { void app.closeClubPost(notice.id); }, onCopy: (channel: 'everytime' | 'instagram') => { void app.copyClubPromo(channel, notice, ready); }, onConfirmOpen: () => { void app.confirmClubOpen(notice.id); } } : undefined, menu: app.authUserId ? { mine: app.clubMine.has(notice.id), onWithdraw: () => { void app.withdrawClub(notice.id); }, onReport: () => { void app.reportClub(notice.id); } } : undefined }; })() : undefined,
    loginOnly: LOGIN_REQUIRED_BOARDS.has(notice.source_id),
    pending: !app.detailAi(notice) && !interests.length && !hasGrad && app.judgePending(notice),
    retry: () => app.retryBody(notice),
    opportunity: app.opportunityShown(notice) ? (() => {
      const record = app.opportunities.get(notice.id), source = app.sourceName(notice);
      const current = app.statusOf(notice) ?? null;
      return { status: current, note: record?.note ?? '', hasRecord: !!record,
        onStatus: (status: OpportunityStatus) => { if (status !== current) void app.saveOpportunityFor(notice, source, { status }, true); },
        onNote: (note: string) => app.saveOpportunityFor(notice, source, { note: note || null }),
        onRemove: () => { void app.removeOpportunityFor(notice); } };
    })() : undefined,
    grad: gradDetail,
    team: app.teamShown(notice) ? app.teamModel(notice) : undefined,
    questions: app.qeShown(notice) ? app.questionsModel(notice) : undefined,
    graduation: app.showsGraduation(notice) ? { connectAi: () => app.openSettings('keys'), aiKeys: (app.byokStatus && !app.byokStatus.disabled ? 1 : 0) + app.aiKeys.filter((key) => !key.disabled).length, tracks: visibleTracks(app.profile), assessment: app.graduationFor(notice), error: app.graduationError } : undefined,
  }} />;
}

/** 휴대폰 앱 안 상세 화면: 뒤로 가기, 상세, 바닥의 원문 열기 */
function ReadingView({ app, notice }: { app: AppController; notice: Notice }) {
  // 본문만 움직인다. 위 막대와 바닥 단추(fixed)는 제자리다.
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => enterDetail(body.current), []);
  return <Fragment>
    <ReadingHeader onBack={() => { markBack(); if (app.sharedDetail) app.closeSharedDetail(); else history.back(); }} />
    {/* 밀려 들어오는 동안 가로로 넘치지 않게 자른다. */}
    <div className="overflow-x-clip">
      <div ref={body} className="reading px-[var(--gutter)] pt-[16px] pb-[calc(96px+env(safe-area-inset-bottom))] [notice-app:has(.update-bar)_&]:pb-[calc(200px+env(safe-area-inset-bottom))]"><Detail app={app} notice={notice} /></div>
    </div>
    <div className="read-actions glass fixed inset-x-0 bottom-0 z-[3] flex gap-[8px] border-t border-line px-[var(--gutter)] pt-[12px] pb-[calc(12px+env(safe-area-inset-bottom))] [&>*]:flex-1 [&>:is(.save-button,.share-button)]:flex-none">
      <SaveButton app={app} notice={notice} />
      <ShareButton app={app} notice={notice} />
      <OpenActions app={app} notice={notice} />
    </div>
  </Fragment>;
}

// 단축키 창은 네이티브 dialog로 연다(포커스 가두기와 Esc 닫기를 브라우저가 맡는다).
function ShortcutsDialog({ app }: { app: AppController }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); }, []);
  return <dialog ref={ref} className="shortcuts w-[min(440px,calc(100vw-32px))] rounded-lg border border-line bg-surface px-[24px] pt-0 pb-[20px] text-ink shadow-pop backdrop:bg-[oklch(0.15_0.01_var(--h)/0.4)]" aria-labelledby="shortcuts-title" onClose={() => { app.shortcutsOpen = false; }}
    onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
    <div className="dialog-head -mr-[8px] flex h-[56px] items-center justify-between">
      <h2 id="shortcuts-title" className="text-[17px] font-bold">단축키</h2>
      <button type="button" className={HEADER_ICON_BUTTON} aria-label="닫기" onClick={(event) => event.currentTarget.closest('dialog')?.close()}><Icon name="close" /></button>
    </div>
    {SHORTCUTS.map((section) => <section className="shortcut-group" key={section.group}>
      <h3 className="mx-0 mt-[12px] mb-[4px] text-[12px] leading-[16px] font-semibold text-ink-3">{section.group}</h3>
      <dl className="m-0">{section.items.map(([label, keys]) => <div className="flex min-h-[36px] items-center justify-between border-t border-line text-[14px]" key={label}><dt>{label}</dt><dd className="m-0"><Kbd keys={keys} /></dd></div>)}</dl>
    </section>)}
    <p className="dialog-foot mt-[12px] text-[12px] text-ink-3">위아래 화살표로도 공지를 옮길 수 있습니다</p>
  </dialog>;
}
