// 설정 화면. 구조와 문구는 원본(첫 쪽 → 하위 쪽)을 따르고, 계정·게시판·내 정보는 다중 사용자 구조에 맞췄다.
// 스위치는 바로 반영되는 설정에만 쓰고(role="switch"), 켜짐·꺼짐을 글자로도 알린다(색에만 의존하지 않는다).
import { applyUpdate, updateAvailable } from './app-update';
import { warmIfCurrent } from './load-recovery';
import { createRoot, type Root } from 'react-dom/client';
import { lazy, Suspense, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { MANUAL_INSTALL_HINT, type ManualInstallMode } from './install-hint';
import { isSoftwareOriginal, threePAnswer, threePFields, type ThreePAnswer } from './graduation-assessment';
import { AiRows } from './ai-connect';
import { PROVIDER_GUIDE, type AiKeyStatus, type AiPreferences, type AiProvider } from './ai-providers';
import { type ByokStatus, type CanvasStatus } from './byok';
import { CANVAS_MODES, composeSummaryTime, displayDeviceName, summaryParts, validDeviceName, type CanvasMode } from './devices';
import { ADMISSION_YEARS, ENROLLMENT, MILITARY, OLD_ADMISSION_YEAR, PROFILE_TEXT_LIMIT, type ProfileTextField, type UserProfile } from './profile';
import { COLLEGES, MAX_PROGRAMS, programKey, programLabel, type Program } from './skku-programs';
import { ProgramPicker } from './onboarding';
import { BOARD_CATALOG, OTHER_BOARDS, boardCollege } from './skku-boards';
// 마우스·터치 끌기는 dnd-kit(MIT), 키보드 순서 바꾸기는 손잡이에서 처리한다.
import { useSortable } from '@dnd-kit/sortable';
import { ReorderHandle, useReorder, type ReorderState } from './reorder-handle';
import { CSS } from '@dnd-kit/utilities';
import { Avatar, BackToGroups, GroupGrid, SwitchRow } from './ui';
import { SegmentedChoice } from './segmented-choice';
import { FEEDBACK_KINDS, FEEDBACK_LIMIT, feedbackProblem, monthDay, type FeedbackKind, type FeedbackResult, type MyFeedback } from './feedback';
import { BADGE, CHEVRON_RIGHT, CHOICE, DANGER_BUTTON, GHOST_BUTTON, INLINE_LINK_BUTTON, NOTE_TEXT, SETTINGS_ACTION, SETTINGS_INPUT, SKELETON_BAR, SOLID_BUTTON, SWITCH, SWITCH_ONLY, TEXT_BUTTON } from './cls';
import { aiKeysLead, connectedAiKeys } from './ai-keys';
import { BoardRequest, BOARD_TRAILING_ROW } from './board-request';
import { InboxPage, type InboxModel } from './inbox-view';
import { ExploreMapPage, type ExploreModel } from './explore-map-view';
import { ClubDirectory } from './club-directory';
import { REJECT_REASONS, type MyClubPost } from './club-apply';
import { MoreMenu } from './more-menu';
import type { AppController } from './app-controller';
import type { SettingsDevice } from './settings-cache';
import type { NotifyKind, NotifyKinds } from './preferences';
import type { BoardRequestResult, BoardRequestState } from './shared-board-requests';

/** 관리자 화면은 관리자 계정이 열 때만 내려받는다(Refine·ECharts가 본 번들에 섞이지 않게 따로 나눈다). */
const loadAdminConsole = (): Promise<typeof import('./admin/admin-console') | undefined> => import('./admin/admin-console');
function AdminLoadFailed() {
  return <button type="button" className={GHOST_BUTTON} onClick={() => updateAvailable() ? applyUpdate() : window.location.reload()}>관리자 화면 다시 불러오기</button>;
}
const AdminConsole = lazy(async () => {
  try {
    const module = await loadAdminConsole();
    if (module?.default) return module;
  } catch { /* A new deployment or lost connection may invalidate the chunk. */ }
  return { default: AdminLoadFailed };
});

/** 관리자 계정이 설정 홈을 보면 쉬는 틈에 관리자 화면 코드와 이 계정의 마지막 데이터를 미리 받아 둔다(관리자 줄을 누르면 바로 그려진다). */
function useAdminWarmup(isAdmin: boolean | undefined, userId: string | null, client: SupabaseClient | null | undefined) {
  useEffect(() => {
    if (!isAdmin || !userId || !client) return;
    let current = true;
    const run = () => { void warmIfCurrent(loadAdminConsole, () => current, client, userId); };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 3000 });
      return () => { current = false; cancelIdleCallback(id); };
    }
    const id = setTimeout(run, 1500);
    return () => { current = false; clearTimeout(id); };
  }, [isAdmin, userId, client]);
}

export interface SettingsModel {
  isAdmin?: boolean;
  adminChecked?: boolean;
  onAdminDenied?: () => void;
  authClient?: SupabaseClient | null;
  configured: boolean;
  pending?: boolean;
  userId: string | null;
  email: string | null;
  name: string | null;
  avatar: string | null;
  authBusy: boolean;
  authError: string;
  signIn: () => void;
  signOut: () => void;
  /** 설정의 하위 쪽: notifications, keywords, profile, keys. null이면 첫 쪽. */
  section: string | null;
  openSection: (section: string | null) => void;
  // 화면
  theme: 'auto' | 'light' | 'dark';
  setTheme: (theme: 'auto' | 'light' | 'dark') => void;
  canInstall: boolean;
  sendFeedback: (kind: FeedbackKind, body: string, email: string) => Promise<FeedbackResult>;
  /** 내가 남긴 문의 최근 20개. 새 함수가 없거나 실패하면 null(구역을 숨긴다). */
  listMyFeedback?: (userId: string) => Promise<MyFeedback[] | null>;
  listBoardRequests: (userId: string) => Promise<BoardRequestState[] | null>;
  submitBoardRequest: (userId: string, name: string, url: string) => Promise<BoardRequestResult>;
  showToast: (message: string) => void;
  questionBlocks?: { key: string; load: () => Promise<{ id: string; createdAt: string; label?: string }[]>; unblock: (id: string) => Promise<boolean> };
  /** iOS Safari: 설치 창이 없어 홈 화면 추가 방법만 알려 준다. */
  /** 설치 창이 없는 브라우저(iOS Safari, 삼성인터넷)에서 홈 화면 추가 방법을 알려 준다. */
  manualInstall?: ManualInstallMode | null;
  install: () => void;
  showShortcuts: () => void;
  // 게시판
  boardOrder: { boards: { id: string; label: string }[]; status: '' | 'saved' | 'failed'; move: (ids: string[]) => void };
  sources: { id: string; label: string; shared_board?: boolean }[];
  subscriptions: string[];
  loading: boolean;
  error: string;
  toggle: (id: string, enabled: boolean) => void;
  /** 동아리·학회 게시판(구독한 사람에게만 있다). 학교 게시판 목록에는 섞지 않고 따로 묶는다. */
  clubBoards?: { campusNotify: boolean; federation: boolean; federationNotify: boolean; hasFederation: boolean; setCampusNotify: (enabled: boolean) => void; setFederationNotify: (enabled: boolean) => void; setFederation: (enabled: boolean) => void; followCount?: number; loadFollowCount?: () => void };
  /** 설정 › 관심 동아리(동아리 찾기)가 쓰는 앱. */
  clubDirectory?: AppController;
  retry: () => void;
  // 키워드
  keywords: string[];
  keywordsPending?: boolean;
  keywordNote: string;
  addKeyword: (word: string) => void;
  removeKeyword: (word: string) => void;
  // 알림
  pushStatus: 'unsupported' | 'checking' | 'off' | 'on' | 'busy' | 'denied';
  pushPending?: boolean;
  pushError: string;
  pushRetry?: boolean;
  enablePush: () => void;
  /** 알림 켜기가 실패했을 때 진단 정보를 문의(버그)로 보낸다. */
  sendPushReport?: () => void;
  disablePush: () => void;
  testNotification: () => void;
  // 내 정보
  profile: UserProfile;
  profileStatus: 'idle' | 'loading' | 'ready' | 'unavailable';
  profileMessage: string;
  profileError: string;
  saveProfile: (profile: UserProfile) => void;
  account?: { busy: boolean; error: string; remove: () => void };
  devicesInfo?: {
    devices: SettingsDevice[];
    /** 기기 목록을 받았는지. 받기 전에는 기기 구역과 그 아래를 그리지 않는다. */
    loaded?: boolean;
    /** 기기 목록을 받지 못했다. 알림 기기 구역에 다시 받기를 보인다. */
    loadFailed?: boolean;
    thisId: string | null;
    summaryTime: string | null;
    hasCanvasToken: boolean;
    busy: boolean;
    error: string;
    refresh: () => void;
    setMode: (mode: string) => void;
    setAlertAll: (enabled: boolean) => void;
    /** 내 댓글에 답글이 달리면 알림(계정 설정). null이면 스위치를 숨긴다. */
    questionReplies?: boolean | null;
    setQuestionReplies?: (enabled: boolean) => void;
    /** 팀원 모집 소식(새 신청·승인·거절) 알림(계정 설정). null이면 스위치를 숨긴다. */
    teamActivity?: boolean | null;
    setTeamActivity?: (enabled: boolean) => void;
    /** 받을 공지 종류 스위치(계정 설정). null이면 구역을 숨긴다. 현장실습 줄은 현장실습 탭이 보일 때만 그린다. */
    notifyKinds?: NotifyKinds | null;
    showCoopKind?: boolean;
    setNotifyKind?: (kind: NotifyKind, enabled: boolean) => void;
    remove: (id: string) => void;
    rename: (id: string, name: string) => Promise<boolean>;
    setSummaryTime: (period: 'am' | 'pm', hour: number, minute: number) => void;
  };
  inbox?: InboxModel;
  explore?: ExploreModel;
  calendar?: {
    auto: { active: boolean; error: string | null; lastRunAt: string | null };
    connected: boolean;
    fetching?: boolean;
    syncedAt: string | null;
    busy: boolean;
    message: string;
    error: string;
    savedCount: number;
    connect: () => void;
    sync: () => void;
    disconnect: () => void;
  };
  byok?: {
    available: boolean;
    loading: boolean;
    busy: boolean;
    error: string;
    status: ByokStatus | null;
    backfill: number;
    register: (apiKey: string) => void;
    remove: () => void;
    ai?: {
      keys: AiKeyStatus[]; prefs: AiPreferences; busy: boolean; error: string; gemini: boolean;
      register: (provider: AiProvider, key: string, model?: string) => void; remove: (provider: AiProvider) => void; savePrefs: (prefs: AiPreferences) => void;
    };
    canvas: CanvasStatus | null;
    canvasBusy: boolean;
    canvasError: string;
    registerCanvas: (token: string) => void;
    removeCanvas: () => void;
  };
}

type Theme = SettingsModel['theme'];
const THEMES: [Theme, string][] = [['auto', '자동'], ['light', '밝게'], ['dark', '어둡게']];
const YEARS = [1, 2, 3, 4, 5];
const SEMESTERS = [1, 2];

// 아이캠퍼스 알림 스위치는 아이캠퍼스 페이지와 알림 페이지가 같은 이름·설명·동작을 쓴다.
const CANVAS_SWITCH_LABEL = '아이캠퍼스 알림';
const CANVAS_SWITCH_HELP = '과제 마감과 하루 요약을 이 기기로 받아요';
function canvasModeAfterToggle(next: boolean, current: CanvasMode): CanvasMode { return next ? (current === 'off' ? 'reminders' : current) : 'off'; }

export const SETTING_ROW_CLASS = 'setting flex flex-col gap-[10px] py-[16px] [.setting+&]:border-t [.setting+&]:border-line [.settings-link+&]:border-t [.settings-link+&]:border-line min-[1280px]:grid min-[1280px]:grid-cols-[minmax(0,1fr)_minmax(0,520px)] min-[1280px]:[align-items:start] min-[1280px]:gap-[24px] min-[1280px]:has-[>.setting-control>.rule-list]:grid-cols-[minmax(0,1fr)] min-[1280px]:has-[>.setting-control>.rule-list]:gap-[8px] min-[1280px]:has-[>.setting-control>.connection-summary]:[&>.setting-text]:pt-[11px] min-[1280px]:has-[>.setting-control>.segmented]:[&>.setting-text]:pt-[14px]';

/** 구역 제목 바로 아래 한 줄 설명. 어느 설정 쪽이든 14px 한 가지이고 아래에 구분선을 두지 않는다. */
const SECTION_NOTE = 'settings-lead m-0 pt-[16px] pb-[12px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]';
/** 구역 안 줄 묶음의 면. 관리자 화면도 같은 모양을 쓴다. */
export const BOX = 'box rounded-lg bg-surface px-[var(--gutter)] min-[720px]:rounded-none min-[720px]:bg-transparent min-[720px]:p-0';

/** 구역 제목 한 줄(제목만, 제목 + 오른쪽 동작). 관리자 화면도 같은 부품을 쓴다. */
export const HEAD = 'settings-head mt-[28px] mb-[8px] text-[14px] leading-[20px] font-semibold text-ink-2';
export const HEAD_ROW = 'settings-head-row mt-[28px] mb-[8px] flex items-center justify-between gap-[12px] pr-[var(--gutter)] min-[720px]:pr-0';
export const HEAD_ROW_TITLE = 'settings-head m-0 text-[14px] leading-[20px] font-semibold text-ink-2';

/** 설정의 한 구역. 쪽에 구역이 하나뿐이면 title을 비우고 label만 준다(쪽 제목과 같은 말을 다시 쓰지 않는다). 제목이 없으면 PC의 윗선도 두지 않는다. */
function Section({ id, title, label, action, children }: { id: string; title?: string; label?: string; action?: ReactNode; children: ReactNode }) {
  if (!title) return <section aria-label={label} className="mt-[24px]"><div className={BOX}>{children}</div></section>;
  return <section aria-labelledby={id}>
    {action ? <div className={HEAD_ROW}><h2 id={id} className={HEAD_ROW_TITLE}>{title}</h2>{action}</div> : <h2 id={id} className={HEAD}>{title}</h2>}
    <div className={`${BOX} min-[720px]:border-t min-[720px]:border-line`}>{children}</div></section>;
}

export function Setting({ name, help, children, className = '' }: { name: string; help?: ReactNode; children?: ReactNode; className?: string }) {
  return <div className={`${SETTING_ROW_CLASS} ${className}`}>
    <div className="setting-text w-full min-w-0"><p className="setting-name text-[15px] leading-[22px] font-medium">{name}</p>{help ? <div className="setting-help mt-[2px] grid gap-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">{help}</div> : null}</div>
    {children ? <div className="setting-control flex w-full min-w-0 flex-col items-stretch gap-[8px] [&>:first-child]:mt-0 [&>.ghost-button]:self-start [&>.solid-button]:self-start min-[1280px]:[&>.ghost-button]:self-end min-[1280px]:[&>.solid-button]:self-end min-[1280px]:[&_.segmented]:self-end min-[1280px]:[&>.time-control]:self-end min-[1280px]:[&>.inline-row]:justify-end min-[1280px]:[&>.field-note]:text-right min-[1280px]:[&>.setting-state]:text-right min-[1280px]:[&>.connection-summary]:justify-end disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60">{children}</div> : null}
  </div>;
}

function SettingsLink({ model, label, help, section }: { model: SettingsModel; label: string; help: string; section: string }) {
  const href = section === 'keys' ? '?view=settings&keys=1' : `?view=settings&section=${section}`;
  // 일반 클릭은 앱 안에서 넘어가고, 새 탭 같은 동작은 브라우저에 맡긴다.
  const open = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    model.openSection(section);
  };
  return <a className="settings-link [@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[64px] items-center justify-between gap-[16px] py-[16px] text-ink no-underline focus-visible:rounded-sm [.settings-link+&]:border-t [.settings-link+&]:border-line [.setting+&]:border-t [.setting+&]:border-line [.switch-row+&]:border-t [.switch-row+&]:border-line [&_.setting-name]:block [&_.setting-help]:block" href={href} onClick={open}>
    <span><span className="setting-name text-[15px] leading-[22px] font-medium">{label}</span><span className="setting-help mt-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">{help}</span></span>
    <span className={`settings-chevron ${CHEVRON_RIGHT}`} aria-hidden="true" />
  </a>;
}

// 뒤로 가기는 머리 줄의 단추(휴대폰은 화살표, 넓은 화면은 X)가 맡는다. 본문에 같은 일을 하는 링크를 또 두지 않는다.
function Back(_props: { model: SettingsModel }) {
  return null;
}

function LoginNote({ model, what }: { model: SettingsModel; what: string }) {
  return <Setting name="로그인이 필요해요" help={`${what}은 로그인하면 쓸 수 있어요`}>
    {model.configured
      ? <button type="button" className={SOLID_BUTTON} disabled={model.authBusy} onClick={model.signIn}>Google 계정으로 계속하기</button>
      : <p className="field-note text-[14px] leading-[20px] text-ink-2">지금은 로그인할 수 없어요. 잠시 뒤 다시 열어 주세요</p>}
  </Setting>;
}

function profileSummary(profile: UserProfile): string {
  if (!profile.programs.length) return '전공과 학년을 알려 주세요';
  const [main, ...rest] = profile.programs;
  return `${programLabel(main)}${rest.length ? ` 외 ${rest.length}개` : ''}${profile.year ? ` · ${profile.year >= 5 ? '5학년 이상' : `${profile.year}학년`}` : ''}`;
}

/** 홈 "AI 연결" 줄의 상태. 이미 불러온 연결 정보만 쓴다. */
function aiConnectState(model: SettingsModel): string {
  const byok = model.byok;
  if (!model.userId) return '로그인하면 키를 연결할 수 있어요';
  if (!byok?.available) return 'Gemini·Groq 키로 공지를 확인해요';
  if (byok.loading) return '확인하고 있어요';
  const names = [byok.status && !byok.status.disabled ? 'Gemini' : '', byok.ai?.keys.some((key) => key.provider === 'groq' && !key.disabled) ? 'Groq' : ''].filter(Boolean);
  return names.length ? `${names.join('·')} 연결됨` : '연결 안 됨';
}

function Overview({ model }: { model: SettingsModel }) {
  useAdminWarmup(model.isAdmin, model.userId, model.authClient);
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px] settings-overview" style={model.pending ? { visibility: 'hidden' } : undefined}>
    <Section id="s-preferences" title="내 설정">
      <SettingsLink model={model} label="알림" help="받을 게시판과 이 기기 알림" section="notifications" />
      <SettingsLink model={model} label="관심 키워드" help={model.keywords.length ? `${model.keywords.length}개 키워드를 쓰고 있어요` : '관심 있는 공지를 골라 봐요'} section="keywords" />
    </Section>
    <Section id="s-account" title="계정">
      {model.userId ? <>
        <div className="account-row flex items-center gap-[14px] py-[16px] [&_.setting-name]:block [&_.setting-help]:block [&_.setting-name]:[overflow-wrap:anywhere] [&_.setting-help]:[overflow-wrap:anywhere]" style={model.pending ? { visibility: 'visible' } : undefined}>
          <Avatar src={model.avatar} size={56} />
          <div><span className="setting-name text-[15px] leading-[22px] font-medium">{model.name ?? model.email ?? '로그인됨'}</span>
            {model.name && model.email ? <span className="setting-help mt-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">{model.email}</span> : null}</div>
        </div>
        <SettingsLink model={model} label="프로필 설정" help={profileSummary(model.profile)} section="profile" />
        <SettingsLink model={model} label="차단 관리" help="댓글에서 차단한 작성자" section="blocks" />
        <Setting name="로그아웃" help="이 기기에서만 나가요. 구독과 저장은 계정에 남아요">
          <button type="button" className={GHOST_BUTTON} disabled={model.authBusy} onClick={model.signOut}>이 기기에서 로그아웃</button>
          {model.authError ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{model.authError}</p> : null}
        </Setting>
      </> : <Setting name="계정" help="로그인하면 구독과 저장이 계정에 남아요">
        {!model.configured ? <p className="field-note text-[14px] leading-[20px] text-ink-2">지금은 로그인할 수 없어요. 잠시 뒤 다시 열어 주세요</p>
          : <button type="button" className={SOLID_BUTTON} disabled={model.authBusy} onClick={model.signIn}>Google 계정으로 계속하기</button>}
        {model.authError ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{model.authError}</p> : null}
      </Setting>}
    </Section>
    {/* AI 키, 아이캠퍼스, 구글 캘린더는 모두 바깥 서비스와 잇는 설정이라 "연결" 한 묶음에 둔다. 줄마다 지금 상태를 보여 눌러 들어가지 않고도 읽게 한다. */}
    <Section id="s-connect" title="연결">
      <SettingsLink model={model} label="AI 연결" help={aiConnectState(model)} section="keys" />
      <SettingsLink model={model} label="아이캠퍼스" help="과제 마감과 하루 요약 알림" section="canvas" />
      <SettingsLink model={model} label="구글 캘린더" help={model.calendar?.connected ? '저장한 공지의 마감을 캘린더에 넣고 있어요' : '저장한 공지의 마감을 구글 캘린더에 넣어요'} section="calendar" />
      <SettingsLink model={model} label="동아리·학회" help="모집 알림, 관심 동아리, 내가 올린 글" section="club" />
    </Section>
    <Section id="s-view" title="화면">
      <Setting name="화면 모드" help="자동은 휴대폰과 PC 설정을 따라요">
        <SegmentedChoice label="화면 모드" options={THEMES} value={model.theme} onPick={model.setTheme} />
      </Setting>
      {/* 컴퓨터(넓은 화면)는 주소창에 브라우저가 설치 단추를 이미 보여 주고, 설치 없이도 알림이 와서 설정에는 두지 않는다. 휴대폰에서만 보인다. */}
      {model.canInstall ? <Setting name="앱 설치" help="홈 화면에서 바로 열어요" className="min-[720px]:hidden">
        <button type="button" className={GHOST_BUTTON} onClick={model.install}>앱으로 설치하기</button>
      </Setting> : null}
      {/* 로그인 뒤에도 설치는 팝업이나 배너로 다시 묻지 않고, 설정의 "화면"에서 원할 때 찾게 한다. 설치한 앱으로 열면 두 줄 모두 보이지 않는다. */}
      {model.manualInstall && !model.canInstall ? <Setting name="앱 설치" help={`${MANUAL_INSTALL_HINT[model.manualInstall].lead}${MANUAL_INSTALL_HINT[model.manualInstall].action}${MANUAL_INSTALL_HINT[model.manualInstall].tail}`} className="min-[720px]:hidden" /> : null}
      <Setting name="단축키" help="키보드로 빠르게 이동해요" className="kbd-only">
        <button type="button" className={GHOST_BUTTON} aria-keyshortcuts="?" onClick={model.showShortcuts}>단축키 보기</button>
      </Setting>
    </Section>
    <Section id="s-info" title="안내">
        <a className="settings-link [@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[64px] items-center justify-between gap-[16px] py-[16px] text-ink no-underline focus-visible:rounded-sm [.settings-link+&]:border-t [.settings-link+&]:border-line [&_.setting-name]:block [&_.setting-help]:block" href="privacy.html">
        <span><span className="setting-name text-[15px] leading-[22px] font-medium">개인정보 처리방침</span>
          <span className="setting-help mt-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">어떤 정보를 어디에 쓰고 어떻게 지우는지 알려 드려요</span></span>
        <span className={`settings-chevron ${CHEVRON_RIGHT}`} aria-hidden="true" />
      </a>
      {/* 문의하기는 앱 안 양식(꺾쇠), 오픈소스는 GitHub로 나가므로 나가는 표시와 낭독용 안내를 따로 둔다. */}
      <SettingsLink model={model} label="문의하기" help="궁금한 점이나 바라는 점을 남겨 주세요" section="feedback" />
      <a className="settings-link [@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[64px] items-center justify-between gap-[16px] py-[16px] text-ink no-underline focus-visible:rounded-sm [.settings-link+&]:border-t [.settings-link+&]:border-line [&_.setting-name]:block [&_.setting-help]:block" href="https://github.com/aniseongu/skku-notice-platform" target="_blank" rel="noopener noreferrer">
        <span><span className="setting-name text-[15px] leading-[22px] font-medium">오픈소스</span>
          <span className="setting-help mt-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">GitHub에서 코드를 볼 수 있어요 · 버전 {__APP_VERSION__}<span className="visually-hidden"> (새 창으로 열려요)</span></span></span>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="mr-[2px] flex-none text-ink-3"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg>
      </a>
    </Section>
    {/* 안내 묶음도 제목을 보여 운영(관리자만)과 섞여 보이지 않게 한다(2026-12-06 사용자 지시). 운영은 맨 아래. */}
    {model.isAdmin ? <Section id="s-admin" title="운영">
      <SettingsLink model={model} label="관리자" help="사용자·서버·신고를 한곳에서 봐요" section="admin" />
    </Section> : null}
    {/* 계정 삭제는 되돌릴 수 없어서 설정의 가장 아래에 따로 둔다. */}
    {model.userId ? <DeleteAccount model={model} /> : null}
  </div>;
}

function BlockedAuthors({ model }: { model: NonNullable<SettingsModel['questionBlocks']> }) {
  const [items, setItems] = useState<{ id: string; createdAt: string; label?: string }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  const loadSeq = useRef(0);
  // 늦게 온 옛 응답이 최신 응답을 덮지 않게 호출 번호를 둔다.
  const load = () => { const seq = ++loadSeq.current; setFailed(false); setItems(null); void model.load().then((rows) => { if (alive.current && seq === loadSeq.current) setItems(rows); }, () => { if (alive.current && seq === loadSeq.current) setFailed(true); }); };
  useEffect(() => { alive.current = true; load(); return () => { alive.current = false; }; }, []); // account key remounts the page
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    <Section id="blocked-authors" label="차단한 작성자">
      {items?.length ? <p className={SECTION_NOTE}>차단은 그 공지에서만, 운영진은 그 동아리에서만 적용돼요</p> : null}
      {failed ? <><p role="status" className={NOTE_TEXT}>차단 목록을 불러오지 못했어요</p><button type="button" className={GHOST_BUTTON} onClick={load}>다시 불러오기</button></> : null}
      {!failed && !items ? <p role="status" className={NOTE_TEXT}>불러오고 있어요</p> : null}
      {items?.length === 0 ? <p className={SECTION_NOTE}>차단한 작성자가 없어요</p> : null}
      {items?.map((item, index) => <Setting key={item.id} name={`차단한 작성자 ${index + 1}`} help={[item.label, Number.isNaN(Date.parse(item.createdAt)) ? '날짜를 알 수 없어요' : `차단한 날 · ${new Intl.DateTimeFormat('ko-KR', { dateStyle: 'long', timeZone: 'Asia/Seoul' }).format(new Date(item.createdAt))}`].filter(Boolean).join(' · ')}>
        <button type="button" className={GHOST_BUTTON} disabled={busy !== null} aria-label={`차단 해제: 차단한 작성자 ${index + 1}`} onClick={() => { setBusy(item.id); void model.unblock(item.id).then((ok) => { if (alive.current && ok) setItems((old) => old?.filter((row) => row.id !== item.id) ?? null); }, () => { /* 실패는 토스트로 알리고 목록은 그대로 둔다 */ }).finally(() => { if (alive.current) setBusy(null); }); }}>차단 해제</button>
      </Setting>)}
    </Section>
  </div>;
}

const permissionText = (status: SettingsModel['pushStatus']) =>
  status === 'unsupported' ? '지원하지 않음'
    : typeof Notification === 'undefined' ? '확인할 수 없음'
      : Notification.permission === 'granted' ? '허용' : Notification.permission === 'denied' ? '차단' : '아직 선택하지 않음';

/** 받지 않는 게시판 고르기. 받는 게시판은 위의 순서 목록에서 끄고 옮긴다. */
/** 게시판 추가(접힌 "게시판 더 보기"를 누르면 열린다): 전공 고르기와 같은 방식이다. 단과대(와 기타 묶음)를 2열 격자로 먼저 고르고, 그 묶음의 게시판을 눌러 바로 추가한다.
 * 검색하면 단과대를 거치지 않고 이름이 맞는 게시판이 바로 나온다. 추가하면 위 "받을 게시판"에 들어가고 이 목록에서는 빠진다. */
function BoardGroups({ model }: { model: SettingsModel }) {
  const [group, setGroup] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searchMinHeight, setSearchMinHeight] = useState(0);
  const resultsRef = useRef<HTMLDivElement>(null);
  const known = new Set(BOARD_CATALOG.map((board) => board.id));
  // 기타 게시판은 "기타 · 사업단", "기타 · 부트캠프"처럼 묶는다(첫 설정의 기타 게시판 소제목과 같다).
  const otherGroup = new Map(OTHER_BOARDS.map((board) => [board.id, `기타 · ${board.group}`]));
  const mine = model.sources.filter((source) => model.subscriptions.includes(source.id));
  const others = model.sources.filter((source) => !model.subscriptions.includes(source.id));
  const groups = new Map<string, typeof others>();
  for (const source of others) {
    const name = source.shared_board ? '기타 · 함께 추가한 게시판' : otherGroup.get(source.id) ?? boardCollege(source.id) ?? (known.has(source.id) ? '기타' : '학교 공통');
    groups.set(name, [...(groups.get(name) ?? []), source]);
  }
  // 단과대는 학교의 단과대학 순서로, 그 뒤에 학교 공통·부트캠프 같은 묶음을 둔다.
  const collegeOrder = COLLEGES.map((college) => college.name);
  const names = [...groups.keys()].sort((a, b) => {
    const rank = (name: string) => (collegeOrder.includes(name) ? collegeOrder.indexOf(name) : 100 + [...otherGroup.values()].indexOf(name) + (otherGroup.size ? 0 : 0));
    return rank(a) - rank(b);
  });
  const needle = query.replace(/\s+/g, '').toLowerCase();
  const found = needle ? others.filter((source) => source.label.replace(/\s+/g, '').toLowerCase().includes(needle)) : [];
  const busy = model.loading;
  const current = group && groups.has(group) ? group : null;   // 묶음의 게시판을 모두 추가했으면 단과대 고르기로 돌아간다
  const row = (source: (typeof others)[number]) => <button key={source.id} type="button" className={CHOICE} disabled={busy} aria-label={`${source.label} 추가`} onClick={() => model.toggle(source.id, true)}>
    <span>{source.label}</span><span className="text-[14px] font-semibold text-accent" aria-hidden="true">추가</span></button>;
  // 더 고를 게시판이 없으면 눌리지 않는 안내 줄을 두지 않는다(누를 수 있는 줄처럼 보여 헷갈린다).
  if (others.length === 0) return null;
  // 접힌 "게시판 더 보기" 줄을 누르면 펼쳐진다. 받는 게시판이 하나도 없으면 처음부터 펼쳐 둔다.
  return <details className={`connection-manual group board-more-list mt-[8px] ${mine.length ? 'border-t border-line' : ''} [&>.input]:mb-[8px] [&>.input]:w-full`} open={mine.length === 0}>
    <summary className={MORE_SUMMARY}>다른 게시판 {others.length}개 더 보기{chevron('M6 9l6 6 6-6', CHEVRON)}</summary>
    <div className="flex flex-col gap-3 pt-3 pb-3">
      <p className="setting-help m-0 text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">단과대를 골라 게시판을 추가해요</p>
      <input className={SETTINGS_INPUT} type="search" aria-label="게시판 검색" placeholder="학과나 단과대 이름으로 찾기" autoComplete="off" value={query}
        onChange={(event) => {
          const next = event.currentTarget.value;
          const currentHeight = resultsRef.current?.getBoundingClientRect().height ?? 0;
          if (next.trim()) setSearchMinHeight((height) => Math.max(height, currentHeight));
          else setSearchMinHeight(0);
          setQuery(next);
        }} />
      <div ref={resultsRef} style={needle ? { minHeight: searchMinHeight } : undefined}>
      {needle
        ? found.length
          ? <div className="choice-list grid overflow-hidden rounded-lg bg-surface" role="group" aria-label="검색 결과">{found.map(row)}</div>
          : <p className="field-note text-[14px] leading-[20px] text-ink-2" role="status">'{query}'에 맞는 게시판이 없어요</p>
        : current
          ? <>
            <BackToGroups current={current} noun={collegeOrder.includes(current) ? '단과대' : '묶음'} onBack={() => setGroup(null)} />
            <div className="choice-list grid overflow-hidden rounded-lg bg-surface" role="group" aria-label={`${current} 게시판`}>{(groups.get(current) ?? []).map(row)}</div>
          </>
          : <GroupGrid label="단과대와 기타 묶음 선택" names={names} onPick={setGroup} />}
      </div>
    </div>
  </details>;
}

/** 하루 요약 시간: 원본처럼 오전·오후, 시, 분을 따로 고른다. 바꾸는 즉시 저장한다. */
function SummaryTime({ info }: { info: NonNullable<SettingsModel['devicesInfo']> }) {
  const saved = summaryParts(info.summaryTime ?? '21:00');
  const [period, setPeriod] = useState<'am' | 'pm'>(saved.period);
  const [hour, setHour] = useState(String(saved.hour));
  const [minute, setMinute] = useState(String(saved.minute).padStart(2, '0'));
  // 저장된 값이 바뀌면(불러왔을 때, 저장했을 때) 입력칸도 맞춘다. 누른 즉시는 입력칸이 먼저 바뀌어서 눌린 모양이 바로 보인다.
  useEffect(() => { const next = summaryParts(info.summaryTime ?? '21:00'); setPeriod(next.period); setHour(String(next.hour)); setMinute(String(next.minute).padStart(2, '0')); }, [info.summaryTime]);
  const disabled = info.summaryTime === null || info.busy;
  const commit = (period: 'am' | 'pm', h: string, m: string) => {
    if (composeSummaryTime(period, Number(h), Number(m)) === (info.summaryTime ?? '')) return;
    info.setSummaryTime(period, Number(h), Number(m));
  };
  return <div className="time-control flex flex-wrap items-center gap-x-[12px] gap-y-[8px]" role="group" aria-labelledby="summary-time-label">
    <SegmentedChoice label="오전 또는 오후" value={period} disabled={disabled} options={[['am', '오전'], ['pm', '오후']] as const}
      onPick={(next) => { setPeriod(next); commit(next, hour, minute); }} />
    <div className="time-numbers flex items-center gap-[6px] [&_span]:text-[14px] [&_span]:text-ink-2">
      <input className="input min-h-[44px] border border-line rounded-md bg-surface text-ink text-[15px] placeholder:text-ink-3 focus:outline-2 focus:outline-accent focus:outline-offset-[-1px] time-number w-[56px] min-w-0 px-[6px] py-[10px] text-center tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:m-0 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:m-0 [&::-webkit-outer-spin-button]:appearance-none" type="number" min={1} max={12} inputMode="numeric" aria-label="시" value={hour} disabled={disabled}
        onChange={(event) => setHour(event.currentTarget.value)} onBlur={() => commit(period, hour, minute)} /><span>시</span>
      <input className="input min-h-[44px] border border-line rounded-md bg-surface text-ink text-[15px] placeholder:text-ink-3 focus:outline-2 focus:outline-accent focus:outline-offset-[-1px] time-number w-[56px] min-w-0 px-[6px] py-[10px] text-center tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:m-0 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:m-0 [&::-webkit-outer-spin-button]:appearance-none" type="number" min={0} max={59} inputMode="numeric" aria-label="분" value={minute} disabled={disabled}
        onChange={(event) => setMinute(event.currentTarget.value)} onBlur={() => commit(period, hour, minute)} /><span>분</span>
    </div>
  </div>;
}

/** 계정 삭제: 되돌릴 수 없어서 설정 맨 아래에 작게 따로 두고, 누르면 질문과 지워지는 것을 보여 준 뒤 한 번 더 확인한다.
 * 토스 확인창처럼 질문이 먼저, 안전한 "닫기"가 왼쪽, 실행이 오른쪽이다. 열면 "닫기"에 포커스를 둬서 Enter로 바로 지워지지 않게 한다. */
function DeleteAccount({ model }: { model: SettingsModel }) {
  const account = model.account;
  const [confirming, setConfirming] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (confirming) { opened.current = true; closeRef.current?.focus(); closeRef.current?.closest('.delete-confirm')?.scrollIntoView({ block: 'nearest' }); }
    else if (opened.current) { opened.current = false; triggerRef.current?.focus(); }
  }, [confirming]);
  if (!account) return null;
  return <div className="delete-account mt-[8px] flex flex-col items-start gap-[10px] pt-[8px] pb-[24px] [&_.text-button]:text-[13px] [&_.text-button]:font-medium [&_.text-button]:text-ink-3">
    {confirming ? <div className="delete-confirm mt-[16px] flex w-full flex-col items-stretch gap-[8px] rounded-lg bg-surface px-[var(--gutter)] py-[16px] [&_.inline-row]:mt-[4px] [&_.inline-row]:grid [&_.inline-row]:grid-cols-[1fr_1fr] min-[720px]:mt-[8px] min-[720px]:items-start min-[720px]:rounded-none min-[720px]:border-t min-[720px]:border-line min-[720px]:bg-transparent min-[720px]:px-0 min-[720px]:pt-[16px] min-[720px]:pb-0 min-[720px]:[&_.setting-help]:max-w-[34rem] min-[720px]:[&_.inline-row]:flex min-[720px]:[&_.inline-row_button]:min-w-[120px]" role="group" aria-labelledby="delete-account-title" aria-describedby="delete-account-help" aria-busy={account.busy}>
      <p id="delete-account-title" className="delete-title m-0 text-[15px] leading-[22px] font-semibold text-ink">계정을 삭제할까요?</p>
      <p id="delete-account-help" className="setting-help mt-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">구독, 키워드, 저장한 공지까지 계정 정보가 모두 삭제돼요. 삭제한 뒤에는 되돌릴 수 없어요</p>
      <div className="inline-row flex flex-wrap gap-[8px] [&_.input]:min-w-0 [&_.input]:flex-[1_1_200px]">
        <button type="button" className={GHOST_BUTTON} ref={closeRef} disabled={account.busy} onClick={() => setConfirming(false)}>닫기</button>
        <button type="button" className="solid-button danger [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))] inline-flex items-center justify-center min-h-[44px] px-[16px] py-0 rounded-md border-0 bg-danger-fill text-[oklch(0.99_0.005_25)] text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] disabled:border disabled:border-line disabled:opacity-60" disabled={account.busy} onClick={account.remove}>{account.busy ? '삭제하고 있어요' : '삭제하기'}</button>
      </div>
    </div> : /* 계정 삭제는 공통 위험 단추의 예외다(사용자 지시 2026-11-17): 눈에 덜 띄는 회색 밑줄 글자로 둔다. */ <button type="button" className="text-button [@media(hover:hover)]:hover:text-ink active:text-ink self-start px-0 py-[10px] border-0 bg-transparent text-ink-2 text-[14px] font-semibold underline underline-offset-[3px]" ref={triggerRef} onClick={() => setConfirming(true)}>계정 삭제</button>}
    {account.error ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{account.error}</p> : null}
  </div>;
}

/** 알림 기기 한 줄: 이름(모델이나 기기 종류), 등록일, 아이캠퍼스 알림 모드. 줄을 누르면 그 자리에서 펼쳐져 이름 바꾸기와 지우기가 나온다(자주 하지 않는 일이라 평소에는 숨긴다). */
function DeviceRow({ device, info }: { device: SettingsDevice; info: NonNullable<SettingsModel['devicesInfo']> }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(device.name ?? '');
  const panel = useId();
  const name = displayDeviceName(device, info.devices);
  const save = async () => { if (validDeviceName(draft) && await info.rename(device.id, draft)) { setEditing(false); setOpen(false); } };
  return <li className="border-t border-line first:border-t-0">
    <button type="button" className="flex min-h-[56px] w-full items-center justify-between gap-[12px] border-0 bg-transparent px-0 py-[10px] text-left text-ink [@media(hover:hover)]:hover:bg-hover active:bg-hover" aria-expanded={open} aria-controls={panel} aria-label={`${name} 관리하기`} onClick={() => setOpen(!open)}>
      <span className="grid min-w-0 gap-[2px]">
        <span className="device-name flex items-center gap-[8px] text-[15px] leading-[22px] font-medium">{name}{device.id === info.thisId ? <b className={BADGE}>이 기기</b> : null}</span>
        <span className="field-note text-[14px] leading-[20px] text-ink-2">{device.createdAt ? `${new Date(device.createdAt).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' })}에 등록` : ''} · 아이캠퍼스 알림 {CANVAS_MODES.find(([mode]) => mode === device.canvasMode)?.[1]}</span>
      </span>
      {chevron('M6 9l6 6 6-6', `flex-none text-ink-3 transition-transform ${open ? 'rotate-180' : ''}`)}
    </button>
    <div id={panel} hidden={!open} className="pb-[12px]">
      {editing
        ? <div className="inline-row flex flex-wrap gap-[8px] [&_.input]:min-w-0 [&_.input]:flex-[1_1_200px]">
          <input className={SETTINGS_INPUT} aria-label={`${name} 이름`} value={draft} maxLength={40} autoFocus onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') void save(); if (event.key === 'Escape') setEditing(false); }} />
          <button type="button" className={SOLID_BUTTON} disabled={info.busy || !validDeviceName(draft)} onClick={() => void save()}>저장하기</button>
          <button type="button" className={GHOST_BUTTON} disabled={info.busy} onClick={() => setEditing(false)}>닫기</button>
        </div>
        : <div className="flex flex-wrap gap-[8px]">
          <button type="button" className={GHOST_BUTTON} disabled={info.busy} aria-label={`${name} 이름 바꾸기`} onClick={() => { setDraft(device.name ?? ''); setEditing(true); }}>이름 바꾸기</button>
          {device.id === info.thisId ? null
            : <button type="button" className={DANGER_BUTTON} disabled={info.busy} aria-label={`${name} 지우기`} onClick={() => info.remove(device.id)}>지우기</button>}
        </div>}
    </div>
  </li>;
}

/** 이 기기 알림의 한 줄 상태. 설정의 다른 스위치처럼 스위치 줄의 설명 한 곳에서만 말한다. */
function pushLine(status: SettingsModel['pushStatus']): string {
  switch (status) {
    case 'unsupported': return '이 브라우저는 알림을 지원하지 않아요';
    case 'denied': return '브라우저 설정에서 알림을 허용하면 켤 수 있어요';
    case 'checking': return '확인하고 있어요';
    case 'busy': return '연결하고 있어요';
    case 'on': return '켜져 있어요';
    default: return '꺼져 있어요';
  }
}

/** 아이캠퍼스 쪽: 토큰 → 알림 켜기 → 하루 요약 시간 순이다. 토큰은 계정에 저장하는 값이라 먼저 넣고, 토큰이 없으면 스위치는 이유와 함께 막힌다.
 * 스위치는 이 기기의 알림 모드(끔/켬)이다. 토큰을 지워도 입력칸이 닫히지 않게 펼침 상태는 따로 둔다. */
function Canvas({ model }: { model: SettingsModel }) {
  const info = model.devicesInfo;
  const refresh = info?.refresh;
  useEffect(() => { if (model.userId) refresh?.(); }, [model.userId, model.pushStatus]);
  const pushOn = model.pushStatus === 'on';
  const thisDevice = info?.devices.find((device) => device.id === info.thisId) ?? null;
  const hasToken = !!info?.hasCanvasToken;
  const mode = thisDevice?.canvasMode ?? null;
  const active = pushOn && hasToken && mode !== null && mode !== 'off';
  const [open, setOpen] = useState(active);
  // 서버에서 늦게 불러온 켜짐 상태도 펼침에 반영한다(한 방향만: 끄는 것은 사용자가 스위치로만 한다).
  useEffect(() => { if (active) setOpen(true); }, [active]);
  // 토큰이 없어지면 스위치는 막히고 닫힌다(다시 연결하면 스위치를 직접 켠다).
  useEffect(() => { if (!hasToken && info?.devices !== undefined) setOpen(false); }, [hasToken]);
  // 펼친 상태에서 이 기기 모드가 꺼짐으로 남아 있으면 켜 준다. 스위치만 켜지고 알림은 안 가는 상태를 만들지 않는다.
  useEffect(() => { if (open && pushOn && hasToken && mode === 'off') info?.setMode('reminders'); }, [open, pushOn, hasToken, mode]);
  if (!model.userId) return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]"><Section id="s-canvas" label="아이캠퍼스"><LoginNote model={model} what="아이캠퍼스 알림" /></Section></div>;
  if (!info) return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]"><Section id="s-canvas" label="아이캠퍼스"><Setting name="아이캠퍼스 알림" help="지금은 설정할 수 없어요. 잠시 뒤 다시 열어 주세요" /></Section></div>;
  const shown = open && hasToken;
  const pushHelp: Record<string, string> = { unsupported: '이 브라우저는 알림을 지원하지 않아요. 최신 브라우저에서 열어 주세요', denied: '브라우저 설정에서 알림을 허용하면 켤 수 있어요', busy: '연결하고 있어요', checking: '확인하고 있어요', off: '알림을 켜면 이 기기로 받아요' };
  const toggle = (next: boolean) => {
    setOpen(next);
    if (next && hasToken && mode === 'off' && !pushOn) info.setMode(canvasModeAfterToggle(true, mode));   // 이 기기 알림이 켜져 있으면 위의 효과가 켠다
    if (!next && mode !== null && mode !== 'off') info.setMode(canvasModeAfterToggle(false, mode));
  };
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    {/* 토큰은 계정에 저장하는 값이라 알림을 켜기 전에도 넣을 수 있다. 입력 방식은 AI 연결 쪽과 같은 줄이다. */}
    <Section id="s-canvas-token" title="토큰"><CanvasRow model={model} alignEnd /></Section>
    <Section id="s-canvas" title="알림">
      <SwitchRow label={CANVAS_SWITCH_LABEL} description={hasToken ? CANVAS_SWITCH_HELP : '토큰을 연결하면 켤 수 있어요'} checked={shown} disabled={info.busy || !hasToken} onChange={toggle} />
      {/* 이 기기 알림이 꺼져 있어도 스위치와 설정은 열린다. 실제로 알림이 가려면 이 기기 알림이 필요해서 같은 자리에서 켜게 한다. */}
      {shown && !pushOn ? <Setting name="이 기기 알림도 켜 주세요" help={pushHelp[model.pushStatus] ?? '알림을 켜면 이 기기로 받아요'}>
        {model.pushStatus === 'off' ? <button type="button" className={GHOST_BUTTON} disabled={model.pushPending} onClick={model.enablePush}>{model.pushRetry ? '다시 시도하기' : '알림 켜기'}</button> : null}
      </Setting> : null}
    </Section>
    {shown ? <>
      <Section id="s-canvas-time" title="하루 요약">
        <Setting name="요약 시간" help="모든 기기에 같은 시간을 적용해요. 할 일이 없어도 알려요">
          <p className="setting-name text-[15px] leading-[22px] font-medium visually-hidden" id="summary-time-label">하루 요약 시간</p>
          <div className="min-[720px]:self-end"><SummaryTime info={info} /></div>
          <p className="field-note text-[14px] leading-[20px] text-ink-2">확인이 늦어지면 알림도 늦어져요</p>
          {info.error ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{info.error}</p> : null}
        </Setting>
        <Setting name="받을 알림" help="요약과 마감을 고르면 하루 전과 3시간 전에도 알려요">
          <SegmentedChoice label="받을 아이캠퍼스 알림" value={mode === 'summary' ? 'summary' : 'reminders'} disabled={!thisDevice || info.busy}
            options={CANVAS_MODES.filter(([value]) => value !== 'off')} onPick={(next: CanvasMode) => info.setMode(next)} />
        </Setting>
      </Section>
    </> : null}
  </div>;
}

function Notifications({ model }: { model: SettingsModel }) {
  const on = model.pushStatus === 'on';
  const info = model.devicesInfo;
  const refresh = info?.refresh;
  // 설정 쪽을 열 때와 이 기기 알림을 켜고 끌 때 기기 목록을 다시 읽는다.
  useEffect(() => { if (model.userId) refresh?.(); }, [model.userId, model.pushStatus]);
  const thisDevice = info?.devices.find((device) => device.id === info.thisId) ?? null;
  const waitDevices = !!model.userId && info?.loaded === false;
  const canToggle = !model.pushPending && (model.pushStatus === 'on' || model.pushStatus === 'off');
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    <Back model={model} />
    <Section id="s-notify" title="이 기기">
      {!model.userId ? <Setting name="이 기기 알림" help="로그인하면 이 기기로 알림을 받을 수 있어요" /> : <div className="[&_.switch-note]:text-[14px] [&_.switch-note]:leading-[20px] [&>.switch-row:first-child]:border-t-0">
        {/* 켜기·끄기는 다른 설정과 같은 스위치다. 눌렀을 때의 흐름(허용 창, 등록)은 그대로이고, 상태는 설명 한 줄로만 말한다. */}
        <SwitchRow label="이 기기 알림" description={pushLine(model.pushStatus)} checked={on} disabled={!canToggle} onChange={(next) => (next ? model.enablePush() : model.disablePush())} />
        {model.pushError ? <p className="field-note error pb-[8px] text-[14px] leading-[20px] text-danger" role="alert">{model.pushError}</p> : null}
        {model.pushError && model.sendPushReport ? <button type="button" className={`${SETTINGS_ACTION} -ml-[8px] mb-[8px] w-fit`} onClick={model.sendPushReport}>문제 알려 주기</button> : null}
        {/* 이 기기에만 적용되는 값이라 이 기기 구역에 둔다. 아이캠퍼스 스위치는 아이캠퍼스 쪽과 같은 줄이다. */}
        {info && on && thisDevice?.alertAllNew != null ? <SwitchRow label="모든 새 공지를 소리와 함께 알리기" description="끄면 관심 키워드나 AI가 고른 공지만 소리가 나요" checked={thisDevice.alertAllNew} disabled={info.busy} onChange={info.setAlertAll} /> : null}
        {info && on && info.hasCanvasToken && thisDevice ? <SwitchRow label={CANVAS_SWITCH_LABEL} description={CANVAS_SWITCH_HELP} checked={thisDevice.canvasMode !== 'off'} disabled={info.busy} onChange={(next) => info.setMode(canvasModeAfterToggle(next, thisDevice.canvasMode))} /> : null}
        {/* 테스트 알림은 이 기기 스위치들 맨 아래(사용자 지시). 단추는 '추가 요청'과 같은 보조 단추다. */}
        {on ? <Setting name="테스트 알림" help="이 기기에 알림이 뜨는지 확인해요" className="border-t border-line"><button type="button" className={GHOST_BUTTON} aria-label="테스트 알림 보내기" disabled={model.pushPending} onClick={model.testNotification}>보내기</button></Setting> : null}
        {/* 기기 설정을 저장하지 못했을 때의 안내는 이 구역에서 한 번만 보인다. */}
        {info?.error ? <p className="field-note error pb-[12px] text-[14px] leading-[20px] text-danger" role="alert">{info.error}</p> : null}
      </div>}
    </Section>
    {/* 기기 목록을 받기 전에는 받을 게시판과 알림 기기 구역을 그리지 않는다. 이 기기 구역의 줄이 나중에 늘어 아래가 밀리지 않게. 보통은 로그인 때 미리 받아 둔다. */}
    {waitDevices ? null : <>
    {model.userId && ((info?.notifyKinds && info.setNotifyKind) || model.clubBoards) ? <NotifyKindsSection model={model}
      noDeviceOn={!!info && info.devices.length === 0 && (model.pushStatus === 'off' || model.pushStatus === 'denied' || model.pushStatus === 'unsupported')} /> : null}
    {model.userId && info && ((info.questionReplies != null && info.setQuestionReplies) || (info.teamActivity != null && info.setTeamActivity))
      ? <Section id="s-my-activity" title="내 활동">
        {info.questionReplies != null && info.setQuestionReplies ? <SwitchRow label="내 댓글에 답글이 달리면 알려줘요" description="내 동아리 글의 새 댓글도 알려줘요. 댓글 내용은 알림에 보이지 않아요" checked={info.questionReplies} disabled={info.busy} onChange={info.setQuestionReplies} /> : null}
        {info.teamActivity != null && info.setTeamActivity ? <SwitchRow label="팀원 모집 신청과 결과를 알려줘요" description="신청자 정보는 알림에 보이지 않아요" checked={info.teamActivity} disabled={info.busy} onChange={info.setTeamActivity} /> : null}
      </Section> : null}
    <BoardsSection model={model} />
    {model.userId && info && (info.devices.length > 0 || info.loadFailed) ? <Section id="s-devices" title="알림 기기">
      {info.loadFailed
        ? <div className="flex flex-col items-start gap-[8px] py-[16px]">
          <p className="field-note error m-0 text-[14px] leading-[20px] text-danger" role="alert">기기 목록을 불러오지 못했어요</p>
          <button type="button" className={GHOST_BUTTON} onClick={info.refresh}>다시 불러오기</button>
        </div>
        : <>
          <p className={SECTION_NOTE}>이 기기는 위에서 끄고, 다른 기기는 눌러서 지워요</p>
          <ul className="device-list rule-list m-0 grid list-none p-0">
            {info.devices.map((device) => <DeviceRow key={device.id} device={device} info={info} />)}
          </ul>
        </>}
    </Section> : null}
    </>}
  </div>;
}

const NOTIFY_KIND_ROWS: { kind: NotifyKind; label: string; description: string }[] = [
  { kind: 'school', label: '성균관대 공지', description: '받는 게시판의 새 공지와 수정 소식이에요' },
  { kind: 'intern', label: '인턴 공고', description: 'AI가 관련 있다고 본 인턴 공고만 알려요' },
  // 현장실습 줄은 뺀다: 현장실습 공지는 새 공지 알림이 없어(20261113140000) 켜고 꺼도 달라지는 게 없다. 알림이 생기면 { kind: 'coop', label: '현장실습', ... }를 다시 넣는다. DB 열·필터는 그대로다.
];

/** 계정 전체의 받을 알림: 공지 종류와 동아리 모집(나머지 동아리 설정은 설정 › 동아리·학회). 끈 종류는 목록·알림함에는 그대로 있고 푸시만 안 와요.
 *  현장실습 줄은 현장실습 탭이 보일 때만 그린다(저장된 값은 숨겨져도 유지). 동아리 줄은 성균관대 공지와 따로 켜고 끈다. */
function NotifyKindsSection({ model, noDeviceOn }: { model: SettingsModel; noDeviceOn: boolean }) {
  const info = model.devicesInfo;
  const kinds = info?.notifyKinds && info.setNotifyKind ? info.notifyKinds : null;
  const clubs = model.clubBoards;
  const rows = kinds ? NOTIFY_KIND_ROWS.filter((row) => row.kind !== 'coop' || !!info?.showCoopKind) : [];   // 현장실습 줄은 NOTIFY_KIND_ROWS에 없다(위 주석)
  const allOff = !!kinds && rows.every((row) => !kinds[row.kind]) && !clubs?.campusNotify && !(clubs?.federation && clubs.federationNotify);
  return <Section id="s-notify-kinds" title="받을 알림">
    {/* 계정 단위 설정이라 숨기지 않는다. 이 계정의 어느 기기에도 알림이 없으면 줄만 흐리게 하고 이유를 말한다(스위치는 계속 눌린다). 안내는 한 줄만: 모두 끔이 우선. */}
    <p className={SECTION_NOTE}>{allOff ? '새 공지 알림을 모두 꺼 두었어요' : noDeviceOn ? '알림을 켜면 받을 수 있어요' : '저장한 공지의 마감 알림은 그대로 와요'}</p>
    <div className={noDeviceOn ? 'opacity-50' : undefined} data-dimmed={noDeviceOn ? 'true' : undefined}>
      {kinds ? rows.map((row) => <SwitchRow key={row.kind} label={row.label} description={row.description} checked={kinds[row.kind]} disabled={!!info?.busy} onChange={(next) => info?.setNotifyKind?.(row.kind, next)} />) : null}
      {clubs ? <>
        <SwitchRow label="동아리·학회 모집 알림" description="교내 모든 동아리의 새 모집 글을 알려줘요" checked={clubs.campusNotify} disabled={model.loading} onChange={clubs.setCampusNotify} />
      </> : null}
    </div>
  </Section>;
}

function BoardsSection({ model }: { model: SettingsModel }) {
  // 받는 게시판 고르기와 순서 바꾸기를 한 목록에서 한다: 줄마다 켜고 끄는 스위치가 있고, 순서 바꾸기를 누르면 옮기는 손잡이가 나온다.
  const [editing, setEditing] = useState(false);
  const order = model.boardOrder;
  const canMove = order.boards.length >= 2;
  return <Section id="s-boards" title="받을 게시판"
    action={canMove ? <button type="button" className={`head-action ${SETTINGS_ACTION} -ml-[8px] -my-[13px]`} onClick={() => setEditing(!editing)}>{editing ? '완료' : '순서 바꾸기'}</button> : undefined}>
    {!model.userId ? <LoginNote model={model} what="게시판 구독" /> : <>
      <p className={SECTION_NOTE}>{!order.boards.length ? '아직 받는 게시판이 없어요. 아래에서 골라 주세요' : editing ? '끌어서 순서를 바꿔요. 바로 저장돼요' : '켠 게시판 순서대로 목록에 보이고, 새 공지는 알림으로 와요'}</p>
      {model.error ? <><p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{model.error}</p>
        <button type="button" className={GHOST_BUTTON} onClick={model.retry}>다시 불러오기</button></> : null}
      {order.boards.length ? <BoardOrderList order={order} editing={editing} onToggle={(id) => model.toggle(id, false)} busy={model.loading} /> : null}
      <BoardGroups model={model} />
      <BoardRequest key={model.userId ?? 'guest'} toast={model.showToast} userId={model.userId}
        listRequests={model.listBoardRequests} submitRequest={model.submitBoardRequest} />
    </>}
  </Section>;
}

// 펼치는 줄(details)은 브라우저 기본 삼각형 대신 다른 곳과 같은 쉐브론을 쓴다. 열리면 위를 향한다.
const SUMMARY = 'rounded-sm [@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[44px] cursor-pointer list-none items-center justify-between py-[12px] text-[14px] text-ink-2 [&::-webkit-details-marker]:hidden';
const MORE_SUMMARY = `${BOARD_TRAILING_ROW} rounded-sm [@media(hover:hover)]:hover:bg-hover active:bg-hover cursor-pointer list-none py-[12px] text-[15px] font-medium text-ink [&::-webkit-details-marker]:hidden`;
const CHEVRON = 'text-ink-3 transition-transform group-open:rotate-180';
function chevron(d: string, className?: string) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" className={className}><path d={d} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

/** 게시판 한 줄. 줄마다 테두리가 있는 따로 떨어진 칸이다. 오른쪽 끝에서 받기를 켜고 끄고(평소), 순서를 바꾸는 중에는 같은 자리의 손잡이로 끈다.
 *  손잡이를 스위치와 같은 오른쪽에 둔 이유: 마우스가 단추 근처에 있는 채로 바로 옮길 수 있게 하려는 것이다(.claude/rules/usability.md). */
function BoardRow({ board, editing, onToggle, busy, reorder }: { board: { id: string; label: string }; editing: boolean; onToggle?: (id: string) => void; busy: boolean; reorder: ReorderState }) {
  const keyboardIndex = reorder.keyboardIndexOf(board.id);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: board.id, disabled: !editing });
  return <li ref={setNodeRef} data-board-id={board.id} style={{ transform: CSS.Transform.toString(transform), transition, order: keyboardIndex }}
    className={`flex min-h-[56px] items-center gap-[12px] rounded-md border bg-surface pr-[6px] pl-[16px] ${isDragging ? 'relative z-10 border-accent shadow-pop' : 'border-line'}`}>
    <span className="order-name min-w-0 flex-1 text-[15px] font-medium [overflow-wrap:anywhere]">{board.label}</span>
    {editing ? <ReorderHandle id={board.id} label={board.label} state={reorder} activatorRef={setActivatorNodeRef} attributes={attributes} listeners={listeners} /> : null}
    {onToggle && !editing ? <button type="button" role="switch" className={SWITCH_ONLY} aria-checked="true" aria-label={`${board.label} 받기`} disabled={busy}
      onClick={() => onToggle(board.id)}><span className={SWITCH} aria-hidden="true" /></button> : null}
  </li>;
}

function BoardOrderList({ order, editing, onToggle, busy = false }: { order: SettingsModel['boardOrder']; editing: boolean; onToggle?: (id: string) => void; busy?: boolean }) {
  const ids = order.boards.map((board) => board.id);
  const { state, shell } = useReorder({
    ids, labelOf: (id) => order.boards.find((board) => board.id === id)?.label ?? '',
    position: (id, list) => `${list.indexOf(String(id)) + 1}번째`,
    onCommit: (next) => order.move(next), active: editing,
  });
  return <div className="order-box py-[4px]">
    {shell(<ul className="order-list m-0 flex list-none flex-col gap-[8px] p-0">
      {order.boards.map((board) => <BoardRow key={board.id} board={board} editing={editing} onToggle={onToggle} busy={busy} reorder={state} />)}
    </ul>)}
    {/* 아래에는 문제가 생겼을 때만 적는다. 저장 성공은 따로 알리지 않는다(바로 저장된다고 위에 이미 적었다). */}
    {editing && order.status === 'failed' ? <p className="field-note error text-[14px] leading-[20px] text-danger m-0 mt-[8px]" role="alert">저장하지 못했어요. 다시 옮기면 또 저장해요</p> : null}
  </div>;
}

function Keywords({ model }: { model: SettingsModel }) {
  const [draft, setDraft] = useState('');
  const add = () => { if (model.keywordsPending || !draft.trim()) return; model.addKeyword(draft); setDraft(''); };
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    <Back model={model} />
    <Section id="s-keywords" label="관심 키워드">
      <div className="setting stacked flex flex-col gap-[10px] py-[16px] [.setting+&]:border-t [.setting+&]:border-line min-[720px]:items-stretch">
        <p className="setting-help text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty] m-0">학교 공지에 낱말이 모두 들어 있으면 관심으로 표시하고 소리로 알려요</p>
        <div className="inline-row flex flex-wrap gap-[8px] [&_.input]:min-w-0 [&_.input]:flex-[1_1_200px]">
          <input className={SETTINGS_INPUT} type="text" autoComplete="off" aria-label="새 키워드" placeholder="예: 겨울방학 인턴" value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); add(); } }} />
          <button type="button" className={SOLID_BUTTON} disabled={model.keywordsPending || !draft.trim()} onClick={add}>추가하기</button>
        </div>
        {model.keywordNote ? <p className="field-note text-[14px] leading-[20px] text-ink-2 m-0" role="status">{model.keywordNote}</p>
          : model.userId ? null : <p className="field-note text-[14px] leading-[20px] text-ink-2 m-0">로그인하면 다른 기기와 같은 키워드를 써요</p>}
      </div>
      <div className="flex flex-col gap-[10px] pb-[16px]">
        <p className="setting-name text-[15px] leading-[22px] font-medium m-0">내 키워드 {model.keywords.length}개</p>
        {model.keywords.length
          ? <ul className="keyword-list m-0 list-none border-t-0 p-0 [&>li]:flex [&>li]:min-h-[60px] [&>li]:items-center [&>li]:justify-between [&>li]:gap-[12px] [&>li]:py-[8px] [&>li]:border-b [&>li]:border-line [&>li]:text-[15px] [&>li:last-child]:border-b-0">{model.keywords.map((word) => <li key={word}><span className="flex min-h-[44px] min-w-0 flex-col justify-center py-[2px] [overflow-wrap:anywhere]"><span>{word}</span>{GENERIC_INTERN_WORD.test(word) ? <span className="field-note text-[14px] leading-[20px] text-ink-2">{INTERN_KEYWORD_NOTE}</span> : null}</span>
            <button type="button" className={DANGER_BUTTON} aria-label={`${word} 삭제`} disabled={model.keywordsPending} onClick={() => model.removeKeyword(word)}>삭제</button></li>)}</ul>
          : <p className="field-note text-[14px] leading-[20px] text-ink-2 m-0">아직 키워드가 없어요. 위에 입력해서 추가해 보세요</p>}
      </div>
    </Section>
  </div>;
}

// 인턴 공고 탭은 모든 글이 인턴이라 "인턴" 같은 넓은 키워드는 그 탭에서 표시하지 않는다(app-controller의 GENERIC_INTERN과 같은 낱말).
// 그 키워드를 가진 사람에게만 그 줄 아래에 알린다(모두에게 보이는 설명을 늘리지 않는다, 토스 규칙). "겨울방학 인턴"처럼 좁힌 키워드는 표시된다.
const GENERIC_INTERN_WORD = /^(인턴|인턴십|인턴쉽|intern|internship)$/i;
const INTERN_KEYWORD_NOTE = '인턴 공고에는 표시하지 않아요. 겨울방학 인턴처럼 좁혀 보세요';

const TEXT_FIELDS: { key: ProfileTextField; name: string; help: string; placeholder: string }[] = [
  { key: 'interests', name: '관심 분야', help: '어떤 일이나 주제에 관심이 있는지 적어요', placeholder: '예: 인공지능, 백엔드 개발, 데이터 분석' },
  { key: 'wants', name: '받고 싶은 공지', help: '꼭 알고 싶은 공지의 종류를 적어요', placeholder: '예: 학부생이 지원할 수 있는 인턴, 장학금, 해커톤' },
  { key: 'avoids', name: '받고 싶지 않은 공지', help: '알림이 오지 않았으면 하는 공지를 적어요', placeholder: '예: 대학원생 전용 모집, 졸업생 대상 채용' },
];

/** AI에게 알려 줄 주관식 3칸. 글자 수를 세어 보여 주고 한 번에 저장한다(쓰는 중에 저장하지 않는다). */
function AboutMe({ model }: { model: SettingsModel }) {
  const { profile } = model;
  // 주관식 컬럼이 아직 없는 데이터가 들어와도 깨지지 않게 빈 글로 본다.
  const saved: Record<ProfileTextField, string> = { interests: profile.interests ?? '', wants: profile.wants ?? '', avoids: profile.avoids ?? '' };
  const stored = JSON.stringify([saved.interests, saved.wants, saved.avoids]);
  const [drafts, setDrafts] = useState<Record<ProfileTextField, string>>(saved);
  useEffect(() => setDrafts(saved), [stored]);
  // 글자 수는 저장될 값(앞뒤 공백 제외) 기준으로 센다.
  const length = (value: string) => [...value.trim()].length;
  const over = TEXT_FIELDS.some(({ key }) => length(drafts[key]) > PROFILE_TEXT_LIMIT);
  const changed = JSON.stringify([drafts.interests.trim(), drafts.wants.trim(), drafts.avoids.trim()]) !== stored;
  const ready = model.profileStatus === 'ready';
  return <Section id="s-about" title="나를 소개해요 (선택)">
    <Setting name="AI가 읽는 내용" help="나에게 맞는 공지와 인턴 공고를 고를 때 참고해요. Google로 보내는 내용이라 이름, 학번, 연락처, 주소는 적지 마세요" />
    {TEXT_FIELDS.map(({ key, name, help, placeholder }) => {
      const count = length(drafts[key]);
      return <Setting key={key} name={name} help={help}>
        <textarea className="input min-h-[44px] px-[12px] py-[10px] border border-line rounded-md bg-surface text-ink resize-y leading-[1.5] text-[14px] placeholder:text-ink-3 focus:outline-2 focus:outline-accent focus:outline-offset-[-1px]" rows={3} aria-label={name} placeholder={placeholder} value={drafts[key]} disabled={!ready}
          aria-describedby={`count-${key}`} onChange={(event) => setDrafts({ ...drafts, [key]: event.currentTarget.value })} />
        <span id={`count-${key}`} className={`counter [align-self:flex-end] text-[12px] tabular-nums ${count > PROFILE_TEXT_LIMIT ? 'over text-danger' : 'text-ink-3'}`} aria-live="polite">{count}/{PROFILE_TEXT_LIMIT}</span>
      </Setting>;
    })}
    {/* 이름과 단추가 한 줄뿐인 줄은 PC에서 세로 가운데로 맞춘다(이름이 위에 붙고 단추만 아래로 처지지 않게). */}
    <Setting name="저장" className="min-[720px]:items-center!">
      <button type="button" className={SOLID_BUTTON} disabled={!ready || !changed || over}
        onClick={() => model.saveProfile({ ...profile, interests: drafts.interests.trim(), wants: drafts.wants.trim(), avoids: drafts.avoids.trim() })}>저장하기</button>
      {over ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{PROFILE_TEXT_LIMIT}자 이하로 적어 주세요</p> : null}
    </Setting>
  </Section>;
}

function CalendarPage({ model }: { model: SettingsModel }) {
  const calendar = model.calendar;
  if (!model.userId) return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]"><Back model={model} /><Section id="s-calendar" label="구글 캘린더"><LoginNote model={model} what="구글 캘린더" /></Section></div>;
  if (!calendar) return null;
  const connected = calendar.connected;
  const syncedAt = calendar.syncedAt ? new Date(calendar.syncedAt).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : null;
  // 서버가 자동으로 맞추려면 연결할 때 받은 구글 장기 열쇠가 서버에 있어야 한다. 예전에 연결한 사람은 한 번 더 연결하면 된다.
  const auto = calendar.auto;
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    <Back model={model} />
    <Section id="s-calendar" label="구글 캘린더">
      <Setting name="성대 공지 캘린더" help={<>마감이 남은 저장 공지를 넣어요
        {connected ? <StatusText tone={auto.active ? 'ok' : 'bad'}>{auto.active ? '연결됨' : '연결이 끊겼어요'}</StatusText> : null}
        {connected && auto.active ? <span className="mt-[2px] block">30분마다 자동으로 반영해요{syncedAt ? ` · 마지막 ${syncedAt}` : ''}</span> : null}
        {connected && !auto.active && auto.error ? <span className="mt-[2px] block">{auto.error}</span> : null}</>}>
        <div className="flex flex-wrap items-center gap-2 min-[720px]:justify-end">
          <span className="flex shrink-0 gap-1">
            {!connected
              ? <button type="button" className="solid-button [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] inline-flex items-center justify-center min-h-[44px] px-3 py-0 rounded-md border-0 bg-accent text-on-accent text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60" aria-label="구글 캘린더에 연결하기" disabled={calendar.busy || calendar.fetching} onClick={calendar.connect}>연결하기</button>
              : auto.active
                ? <button type="button" className="ghost-button [@media(hover:hover)]:hover:bg-hover active:bg-hover inline-flex items-center justify-center rounded-md border border-line bg-surface text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] key-action min-h-[44px] px-3 py-0 text-ink disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60" disabled={calendar.busy || calendar.fetching} onClick={calendar.sync}>{calendar.busy ? '반영하는 중' : '지금 반영하기'}</button>
                : <button type="button" className="solid-button [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] inline-flex items-center justify-center min-h-[44px] px-3 py-0 rounded-md border-0 bg-accent text-on-accent text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60" disabled={calendar.busy || calendar.fetching} onClick={calendar.connect}>다시 연결하기</button>}
            {connected ? <button type="button" className={DANGER_BUTTON} disabled={calendar.busy || calendar.fetching} onClick={calendar.disconnect}>연결 끊기</button> : null}
          </span>
        </div>
        {calendar.message ? <p className="field-note ok text-[14px] leading-[20px] text-accent m-0" role="status">{calendar.message}</p> : null}
        {calendar.error ? <p className="field-note error text-[14px] leading-[20px] text-danger m-0" role="alert">{calendar.error}</p> : null}
      </Setting>
      <div className="setting stacked flex flex-col gap-[10px] py-[16px] [.setting+&]:border-t [.setting+&]:border-line min-[720px]:items-stretch">
        <Guide bare label="연결하는 방법" steps={[
          '"구글 캘린더에 연결하기"를 눌러 구글 허용 화면으로 가요',
          '"확인되지 않은 앱"이라고 나오면 "고급"을 누른 뒤 "계속"을 눌러요',
          '허용하고 돌아오면 "성대 공지" 캘린더가 생기고 마감이 바로 들어가요',
        ]} />
      </div>
    </Section>
  </div>;
}

/** 전공 바꾸기: 첫 설정으로 돌아가지 않고 이 자리에서 바로 고른다. 학과를 누르면 바로 저장하고, 게시판은 건드리지 않는다(게시판은 알림 설정에서 고른다). */
function ProgramEditor({ programs, ready, onChange }: { programs: Program[]; ready: boolean; onChange: (next: Program[]) => void }) {
  const [editing, setEditing] = useState<'main' | 'double' | null>(null);
  const [main, ...doubles] = programs;
  const name = (program: Program) => `${programLabel(program)}${program.department ? ` (${program.college})` : ''}`;
  const pick = (picked: Program) => {
    const others = doubles.filter((p) => programKey(p) !== programKey(picked));
    onChange(editing === 'main' ? [picked, ...others] : [main, ...others, picked].slice(0, MAX_PROGRAMS));
    setEditing(null);
  };
  // 고르는 칸은 누른 줄 바로 아래에 열고, 열리면 화면 안으로 옮긴다. 닫기는 제목 줄에 있어 긴 목록 끝까지 내려가지 않는다.
  const pickerRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (editing) pickerRef.current?.scrollIntoView({ block: 'nearest' }); }, [editing]);
  const picker = <div ref={pickerRef} className="setting stacked flex flex-col gap-[10px] py-[16px] [.setting+&]:border-t [.setting+&]:border-line min-[720px]:items-stretch">
    <div className="flex items-center justify-between gap-2">
      <p className="setting-name text-[15px] leading-[22px] font-medium m-0">{editing === 'main' ? '주전공을 골라 주세요' : '복수전공을 골라 주세요'}</p>
      <button type="button" className="text-button [@media(hover:hover)]:hover:text-ink active:text-ink self-start py-[10px] border-0 bg-transparent text-ink-2 text-[14px] font-semibold underline underline-offset-[3px] min-h-[44px] px-2" onClick={() => setEditing(null)}>닫기</button>
    </div>
    <ProgramPicker current={editing === 'main' ? main : null} onPick={pick} lead={false} listClass="max-h-[min(55vh,420px)] overflow-y-auto" />
  </div>;
  return <>
    <Setting name="주전공" help={main ? name(main) : '아직 없어요'}>
      <button type="button" className={GHOST_BUTTON} disabled={!ready} onClick={() => setEditing(editing === 'main' ? null : 'main')}>{main ? '바꾸기' : '고르기'}</button>
    </Setting>
    {editing === 'main' ? picker : null}
    <Setting name="복수전공" help={doubles.length ? doubles.map(name).join(', ') : '없어요'}>
      <div className="inline-row flex flex-wrap gap-[8px] [&_.input]:min-w-0 [&_.input]:flex-[1_1_200px]">
        {doubles.map((program) => <button key={programKey(program)} type="button" className={GHOST_BUTTON} disabled={!ready} aria-label={`${programLabel(program)} 빼기`}
          onClick={() => onChange(programs.filter((p) => programKey(p) !== programKey(program)))}>{programLabel(program)} 빼기</button>)}
        {main && programs.length < MAX_PROGRAMS ? <button type="button" className={GHOST_BUTTON} disabled={!ready} onClick={() => setEditing(editing === 'double' ? null : 'double')}>추가하기</button> : null}
      </div>
    </Setting>
    {editing === 'double' ? picker : null}
  </>;
}

function Profile({ model }: { model: SettingsModel }) {
  const { profile } = model;
  const save = (patch: Partial<UserProfile>) => model.saveProfile({ ...profile, ...patch });
  const [main, ...doubles] = profile.programs;
  if (!model.userId) return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]"><Back model={model} /><Section id="s-profile" title="프로필 설정"><LoginNote model={model} what="프로필 설정" /></Section></div>;
  const ready = model.profileStatus === 'ready';
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]" style={model.pending ? { visibility: 'hidden' } : undefined}>
    <Back model={model} />
    <div className="profile-hero flex items-center gap-[16px] pt-[20px] pb-[4px] [&_p]:m-0" style={model.pending ? { visibility: 'visible' } : undefined}>
      <Avatar src={model.avatar} size={64} />
      <div><p className="setting-name text-[15px] leading-[22px] font-semibold">{model.name ?? model.email ?? '로그인됨'}</p>{model.name && model.email ? <p className="setting-help mt-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">{model.email}</p> : null}</div>
    </div>
    <Section id="s-major" title="전공">
      <ProgramEditor programs={profile.programs} ready={ready} onChange={(programs) => save({ programs })} />
    </Section>
    <Section id="s-school" title="학교 정보">
      <Setting name="학년" help="인턴 공고의 지원 자격을 가릴 때만 써요"><SegmentedChoice label="학년" value={profile.year} disabled={!ready}
        options={YEARS.map((year) => [year, year === 5 ? '5학년~' : `${year}학년`] as const)} onPick={(year) => save({ year })} /></Setting>
      <Setting name="학기"><SegmentedChoice label="학기" value={profile.semester} disabled={!ready}
        options={SEMESTERS.map((value) => [value, `${value}학기`] as const)} onPick={(semester) => save({ semester })} /></Setting>
      <Setting name="재학 상태"><SegmentedChoice label="재학 상태" value={profile.enrollmentStatus} disabled={!ready}
        options={ENROLLMENT.map((value) => [value, value] as const)} onPick={(enrollmentStatus) => save({ enrollmentStatus })} /></Setting>
      <Setting name="병역"><SegmentedChoice label="병역" value={profile.militaryService} disabled={!ready}
        options={MILITARY.map((value) => [value, value] as const)} onPick={(militaryService) => save({ militaryService })} /></Setting>
    </Section>
    <Section id="s-internship" title="인턴십 졸업요건">
      {isSoftwareOriginal(profile) ? <>
        <Setting name="입학 연도" help="입학 연도마다 졸업요건이 달라요. 학번 전체는 받지 않아요">
          <SegmentedChoice label="입학 연도" grid value={profile.admissionYear} disabled={!ready}
            options={[...ADMISSION_YEARS, OLD_ADMISSION_YEAR].map((value) => [value, value === OLD_ADMISSION_YEAR ? '2016 이전' : `${value}`] as const)}
            onPick={(admissionYear) => save({ admissionYear })} /></Setting>
      </> : null}
      <Setting name="3품 인턴십" help="인턴십 영역을 채웠다면 인턴 공고에서 이 요건을 빼 드려요">
        <SegmentedChoice label="3품 인턴십" value={threePAnswer(profile)} disabled={!ready}
          options={[['done', '채웠어요'], ['todo', '아직이에요'], ['no', '안 해요']] as const}
          onPick={(value) => save(threePFields(value as ThreePAnswer))} /></Setting>
      {isSoftwareOriginal(profile) ? <>
        <Setting name="솦 인턴십" help="마쳤다면 인턴 공고에서 이 요건을 빼 드려요">
          <SegmentedChoice label="솦 인턴십" value={profile.deptInternshipDone === null ? null : profile.deptInternshipDone ? 'yes' : 'no'} disabled={!ready}
            options={[['yes', '마쳤어요'], ['no', '아직이에요']] as const}
            onPick={(value) => save({ deptInternshipDone: value === 'yes' })} /></Setting>
      </> : null}
    </Section>
    <AboutMe model={model} />
    {model.profileMessage ? <p className="field-note ok text-[14px] leading-[20px] text-accent" role="status">{model.profileMessage}</p> : null}
    {model.profileError ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{model.profileError}</p> : null}
    {model.profileStatus === 'unavailable' ? <p className="field-note text-[14px] leading-[20px] text-ink-2">지금은 프로필을 불러올 수 없어요. 잠시 뒤 다시 열어 주세요</p> : null}
  </div>;
}

// bare: 이미 위에 구분선이 있는 묶음 안에서는 자기 윗선과 여백을 없애 선이 두 줄로 겹치지 않게 한다.
/** 접는 안내(details). 변형: 기본(설정 연결 방법), compact(작은 글), numbered(번호 원 + 부제·끝 안내, AI 키·아이캠퍼스 토큰 받는 방법). */
export function Guide({ label, steps, bare = false, open = false, compact = false, numbered = false, sub, note }: { label: string; steps: ReactNode[]; bare?: boolean; open?: boolean; compact?: boolean; numbered?: boolean; sub?: string; note?: string }) {
  if (numbered) {
    return <div className="setting stacked flex flex-col gap-[10px] py-[16px] [.setting+&]:border-t [.setting+&]:border-line min-[720px]:items-stretch"><details className="group w-full">
      <summary className="rounded-sm [@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[44px] cursor-pointer list-none items-center justify-between text-[15px] font-semibold text-ink [&::-webkit-details-marker]:hidden"><span className="flex flex-col py-1">{label}{sub ? <span className="text-[13px] font-normal text-ink-3">{sub}</span> : null}</span>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="text-ink-3 transition-transform group-open:rotate-180"><path d="M6 9l6 6 6-6" /></svg></summary>
      <div className="flex flex-col gap-3 pb-2 pt-1">
        <ol className="m-0 flex list-none flex-col gap-2 p-0">
          {steps.map((step, index) => <li key={index} className="flex items-start gap-2 text-[13px] leading-[20px] text-ink-2">
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-pill bg-sunken text-[12px] font-semibold text-ink-2">{index + 1}</span>
            <span>{step}</span></li>)}
        </ol>
        {note ? <p className="m-0 text-[13px] text-ink-3">{note}</p> : null}
      </div>
    </details></div>;
  }
  if (compact) {
    return <details open={open} className="group"><summary className="rounded-sm [@media(hover:hover)]:hover:bg-hover active:bg-hover flex min-h-[36px] cursor-pointer list-none items-center gap-1 text-[13px] text-ink-3 [&::-webkit-details-marker]:hidden">{label}{chevron('M6 9l6 6 6-6', 'h-4 w-4 text-ink-3 transition-transform group-open:rotate-180')}</summary><ol className="m-0 mb-1 mt-1 flex list-decimal flex-col gap-1 pl-5 text-[13px] text-ink-2">{steps.map((step, index) => <li key={index}>{step}</li>)}</ol></details>;
  }
  return <details open={open} className={`connection-manual group ${bare ? 'mt-0 border-t-0' : 'mt-[8px] border-t border-line'} [&>.input]:mb-[8px] [&>.input]:w-full`}><summary className={SUMMARY}>{label}{chevron('M6 9l6 6 6-6', CHEVRON)}</summary><ol className="steps m-0 rounded-md bg-sunken py-[12px] pr-[16px] pl-[36px] text-[14px] leading-[22px] text-ink-2 [&_li+li]:mt-[6px]">{steps.map((step, index) => <li key={index}>{step}</li>)}</ol></details>;
}

export const ext = (href: string, text: string) => <a href={href} target="_blank" rel="noopener noreferrer">{text}</a>;

/** 키 한 줄: 저장 상태와 입력하기·수정하기, 눌러서 펼치는 입력칸, 받는 방법 안내(원본의 연결 키 줄과 같은 모양). */
function KeyRow({ name, help, state, children, guide }: { name: string; help: string; state: string; children?: ReactNode; guide?: ReactNode }) {
  return <Setting name={name} help={help}>
    <div className="connection-summary flex min-h-[44px] flex-wrap items-center gap-x-[16px] gap-y-[8px] [&_.field-note]:[overflow-wrap:anywhere]"><span className="setting-state text-[13px] leading-[22px] font-medium text-ink-2">{state}</span>{children}</div>
    {guide}
  </Setting>;
}

const STATUS_TONE = { ok: 'text-accent', bad: 'text-danger', muted: 'text-ink-3' };

/** 연결 상태: 면과 테두리 없는 글자와 작은 점. 눌리는 단추와 모양이 겹치지 않게 이름·설명 아래에 둔다(키·토큰·캘린더가 같이 쓴다). */
export function StatusText({ tone, children }: { tone: keyof typeof STATUS_TONE; children: ReactNode }) {
  return <span role="status" className={`mt-[4px] flex items-center gap-[6px] text-[13px] leading-[20px] font-medium ${STATUS_TONE[tone]}`}><span aria-hidden="true" className="size-[6px] shrink-0 rounded-full bg-current" />{children}</span>;
}

const SECRET_LABELS = { empty: '미설정', saved: '저장됨', disabled: ' (사용 중지됨)', broken: '', retry: '', close: '닫기', add: '입력하기', edit: '수정하기', remove: '지우기', save: '저장하기' };

/** 비밀 한 줄: 저장 상태, 입력하기·수정하기·지우기, 눌러서 펼치는 입력칸과 받는 방법(Gemini 키와 아이캠퍼스 토큰이 같이 쓴다). */
export function SecretRow({ name, help, placeholder, status, loading, busy, error, onRegister, onRemove, guide, valid, note, labels = SECRET_LABELS, extra, alignEnd = false, removable = true }: {
  removable?: boolean; note?: string | null; labels?: typeof SECRET_LABELS; extra?: ReactNode; alignEnd?: boolean;
  name: string; help: string; placeholder: string;
  status: { keyHint: string; disabled: boolean; lastError: string | null } | null;
  loading: boolean; busy: boolean; error: string;
  onRegister: (value: string) => void; onRemove: () => void; guide: ReactNode; valid?: (value: string) => boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [shown, setShown] = useState(false);
  const [value, setValue] = useState('');
  // 저장이 끝나 상태가 바뀌면 입력칸을 닫고 비운다. 값은 이 입력칸 밖에 남기지 않는다.
  useEffect(() => { if (status) { setValue(''); setEditing(false); setShown(false); } setConfirming(false); }, [status?.keyHint, !!status]);
  const state = loading ? '확인 중' : status ? (status.disabled && labels.broken ? labels.broken : `${labels.saved} ····${status.keyHint}${status.disabled ? labels.disabled : ''}`) : labels.empty;
  const retry = status?.disabled && labels.retry ? labels.retry : labels.edit;
  const form = !status && !loading || editing;
  // 연결 전에는 입력칸이 처음부터 보이고, 받는 방법은 아래에 접어 둔다. 연결하면 키 끝자리를 칩 안에 보여 준다.
  const statusNode = form || confirming ? null : <StatusText tone={status ? (status.disabled ? 'bad' : 'ok') : 'muted'}>{state}</StatusText>;
  return <Setting name={name} help={<>{help}{statusNode}</>}>
    {form ? <>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <input className={`${SETTINGS_INPUT} w-full pr-11`} type={shown ? 'text' : 'password'} autoComplete="off" spellCheck={false} aria-label={name}
            placeholder={placeholder} value={value} disabled={busy} onChange={(event) => setValue(event.currentTarget.value.trim())} />
          <button type="button" className="absolute right-0 top-0 grid h-full w-11 place-items-center border-0 bg-transparent p-0 text-ink-3 [@media(hover:hover)]:hover:text-ink active:text-ink" aria-label={shown ? '숨기기' : '보기'} aria-pressed={shown} disabled={busy} onClick={() => setShown(!shown)}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {shown ? <><path d="M17.94 17.94A10.4 10.4 0 0 1 12 20C5 20 1 12 1 12a18.5 18.5 0 0 1 5.06-5.94M9.9 4.24A9.1 9.1 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></> : <><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></>}
            </svg>
          </button>
        </div>
        <button type="button" className="solid-button [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] inline-flex items-center justify-center py-0 rounded-md border-0 bg-accent text-on-accent text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] min-h-[44px] min-w-[96px] shrink-0 px-4 disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60" aria-label={`${name} ${labels.save}`} disabled={busy || !value || (valid ? !valid(value) : false)} onClick={() => onRegister(value)}>{busy ? '확인 중' : labels.save}</button>
      </div>
      {extra}
      {error ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{error}</p> : null}
      {status ? <button type="button" className="text-button [@media(hover:hover)]:hover:text-ink active:text-ink px-0 py-[10px] border-0 bg-transparent text-ink-2 text-[14px] font-semibold underline underline-offset-[3px] self-start" disabled={busy} onClick={() => { setEditing(false); setValue(''); setShown(false); }}>{labels.close}</button> : null}
      {guide}
    </> : confirming ? <>
      <p className={`m-0 text-[14px] text-ink ${alignEnd ? 'min-[720px]:text-right' : ''}`}>{name} 연결을 끊을까요?</p>
      <div className={`flex gap-2 ${alignEnd ? 'min-[720px]:justify-end' : ''}`}>
        <button type="button" className={`${DANGER_BUTTON} key-action`} aria-label={`${name} 연결 끊기 확인`} disabled={busy} onClick={onRemove}>끊기</button>
        <button type="button" className="ghost-button [@media(hover:hover)]:hover:bg-hover active:bg-hover inline-flex items-center justify-center rounded-md border border-line bg-surface text-ink text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] key-action min-h-[44px] px-4 py-0 disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60" disabled={busy} onClick={() => setConfirming(false)}>취소</button>
      </div>
    </> : <>
      <div className={`flex items-center gap-2 ${alignEnd ? 'min-[720px]:justify-end' : ''}`}>
        <span className="flex shrink-0 gap-2"><button type="button" className="ghost-button [@media(hover:hover)]:hover:bg-hover active:bg-hover inline-flex items-center justify-center rounded-md border border-line bg-surface text-ink text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] key-action min-h-[44px] px-3 py-0 disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60" aria-label={`${name} ${retry}`} disabled={loading} onClick={() => setEditing(true)}>{retry}</button>
        {status && removable ? <button type="button" className={`${DANGER_BUTTON} key-action`} aria-label={`${name} ${labels.remove}`} disabled={busy} onClick={() => setConfirming(true)}>{labels.remove}</button> : null}</span>
      </div>
      {status?.lastError && !labels.broken ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{status.lastError}</p> : null}
      {/* 안내는 위의 단추와 같은 쪽에 붙인다(부모의 field-note 오른쪽 정렬 규칙을 받지 않게 다른 이름을 쓴다). */}
      {note ? <p className={`key-note m-0 text-[14px] leading-[20px] text-ink-2 ${alignEnd ? 'min-[720px]:text-right' : ''}`} role="status">{note}</p> : null}
      {error ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{error}</p> : null}
    </>}
  </Setting>;
}

function CanvasRow({ model, alignEnd }: { model: SettingsModel; alignEnd: boolean }) {
  const { byok } = model;
  const help = '과제 마감을 확인하는 데 써요';
  if (!byok?.available) {
    return <KeyRow name="아이캠퍼스 토큰" help={help} state="준비 중" guide={null}>
      <span className="field-note text-[14px] leading-[20px] text-ink-2">지금은 토큰을 저장할 수 없어요. 잠시 뒤 다시 열어 주세요</span>
    </KeyRow>;
  }
  return <><SecretRow name="아이캠퍼스 토큰" help={help} alignEnd={alignEnd} placeholder="토큰을 붙여 넣어 주세요" status={byok.canvas} loading={byok.loading} busy={byok.canvasBusy}
    labels={{ empty: '연결 안 됨', saved: '연결됨', disabled: ' (사용 중지됨)', broken: '', retry: '', close: '닫기', add: '연결하기', edit: '바꾸기', remove: '연결 끊기', save: '연결하기' }}
    error={byok.canvasError} onRegister={byok.registerCanvas} onRemove={byok.removeCanvas} guide={null}
    valid={(value) => /^[0-9A-Za-z~_-]{16,200}$/.test(value)} />
    <Guide numbered label="토큰은 어디서 받나요?" sub="무료로 만들 수 있어요" note="읽기만 하고 내용은 바꾸지 않아요"
      steps={[<>{ext('https://canvas.skku.edu/profile/settings', '아이캠퍼스 설정')}에서 로그인해요</>, '"새 액세스 토큰"을 눌러요', '이름을 적고 "토큰 생성"을 눌러요', '토큰을 복사해요. 한 번만 보여요', '위 칸에 붙여 넣고 "연결하기"를 눌러요']} /></>;
}

function Keys({ model }: { model: SettingsModel }) {
  if (!model.userId) return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]"><Back model={model} /><Section id="s-keys" label="AI 연결"><LoginNote model={model} what="AI 연결" /></Section></div>;
  // Gemini와 Groq를 모두 연결했을 때만 칩과 버튼을 오른쪽 끝에 붙인다. 하나라도 비어 있으면 그대로 둔다.
  const ai = model.byok?.ai;
  const allConnected = !!model.byok?.status && !!ai && ai.keys.some((key) => key.provider === 'groq');
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    <Back model={model} />
    <Section id="s-ai" label="AI 연결">
      {/* 키를 몇 개 연결했느냐에 따라 달라지는 동작을 한 줄로 말한다(구역 제목 바로 아래, 구역마다 하나). */}
      {model.byok?.available ? <p className={SECTION_NOTE}>{aiKeysLead(connectedAiKeys(model))}</p> : null}
      {/* 키가 없을 때만: 받는 곳 링크를 입력칸 위(첫 화면)에 둔다. 단계별 안내는 아래 "키는 어디서 받나요?"에 그대로 있다. */}
      {model.byok?.available && connectedAiKeys(model) === 0 ? <p className="ai-key-links m-0 flex flex-wrap items-center gap-x-[4px] pt-[2px] text-[14px] leading-[21px] text-ink-2">무료 키 받는 곳
        <a className={INLINE_LINK_BUTTON} href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Gemini</a>
        <a className={INLINE_LINK_BUTTON} href={PROVIDER_GUIDE.groq.url} target="_blank" rel="noopener noreferrer">Groq</a></p> : null}
      <AiRows byok={model.byok} alignEnd={allConnected} />
    </Section>
  </div>;
}

const FEEDBACK_HINT: Record<FeedbackKind, string> = { question: '궁금한 점을 적어 주세요', bug: '어떤 화면에서 무엇이 안 됐는지 적어 주세요', idea: '바라는 점을 적어 주세요' };

const FEEDBACK_STATUS = { open: 'text-ink-2', done: 'text-accent' } as const;

/** 양식 아래 "내가 남긴 문의". 상태는 색과 글자로 함께 알린다. 목록을 못 받으면(새 함수 전, 오류) 구역째 숨기고, 계정이 바뀌면 key로 통째로 새로 만든다. */
function MyFeedbackList({ model, userId, refresh }: { model: SettingsModel; userId: string; refresh: number }) {
  const [rows, setRows] = useState<MyFeedback[] | null>(null);
  // 셸이 다시 그려질 때마다 함수 값이 새로 만들어지므로 ref에 두고, 계정과 새로고침 신호가 바뀔 때만 다시 받는다.
  const loadRef = useRef(model.listMyFeedback);
  loadRef.current = model.listMyFeedback;
  useEffect(() => {
    let live = true;
    void loadRef.current?.(userId).then((next) => { if (live && next) setRows(next); });
    return () => { live = false; };
  }, [userId, refresh]);
  if (!rows?.length) return null;
  return <Section id="s-feedback-mine" title="내가 남긴 문의">
    {rows.map((row) => <div key={row.id} className="feedback-mine flex flex-col gap-[2px] py-[14px] [&+&]:border-t [&+&]:border-line">
      <p className="m-0 flex items-baseline justify-between gap-[12px] text-[13px] leading-[19px] text-ink-2"><span>{FEEDBACK_KINDS.find(([id]) => id === row.kind)?.[1]} · {monthDay(row.createdAt)}</span>
        <span className={`inline-flex items-center gap-[6px] font-semibold ${row.resolvedAt ? FEEDBACK_STATUS.done : FEEDBACK_STATUS.open}`}><span aria-hidden="true" className={`size-[8px] rounded-full ${row.resolvedAt ? 'bg-accent' : 'bg-ink-3'}`} />{row.resolvedAt ? `반영했어요 · ${monthDay(row.resolvedAt)}` : '확인하고 있어요'}</span></p>
      <p className="m-0 line-clamp-2 text-[15px] leading-[22px] text-ink [overflow-wrap:anywhere]">{row.body}</p>
    </div>)}
  </Section>;
}

function Feedback({ model }: { model: SettingsModel }) {
  const [kind, setKind] = useState<FeedbackKind>('question');
  const [body, setBody] = useState('');
  const [email, setEmail] = useState('');
  const [mailTouched, setMailTouched] = useState(false);
  const [state, setState] = useState<'idle' | 'sending' | FeedbackResult>('idle');
  const [sentCount, setSentCount] = useState(0);
  const wrap = 'settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]';
  if (!model.userId) return <div className={wrap}><Back model={model} /><Section id="s-feedback" label="문의하기"><LoginNote model={model} what="문의하기" /></Section></div>;
  const problem = feedbackProblem(body, email);
  const mailProblem = email.trim() ? feedbackProblem('x', email) : null;
  // 글을 고치면 이전 결과 문구는 지운다. 하루 한도는 고쳐도 풀리지 않으니 그대로 둔다.
  const edited = () => { if (state === 'ok' || state === 'error') setState('idle'); };
  const submit = async () => {
    if (problem || state === 'sending' || state === 'limit') return;
    setState('sending');
    const result = await model.sendFeedback(kind, body, email);
    if (result === 'ok') { setBody(''); setSentCount((count) => count + 1); }
    setState(result);
  };
  const blocked = !!problem || state === 'sending' || state === 'limit';
  // 막힌 단추 아래에는 풀리는 조건을 한 줄로 적는다(메일 오류는 메일 칸 아래에 따로 보인다).
  const reason = state === 'limit' ? '오늘은 5번까지 보낼 수 있어요. 내일 다시 보내 주세요' : problem && !mailProblem ? '내용을 적으면 보낼 수 있어요' : mailProblem ? '메일 주소를 고치면 보낼 수 있어요' : '';
  const over = body.length > FEEDBACK_LIMIT;
  const message = state === 'ok' ? '보냈어요. 남겨 주셔서 고마워요' : state === 'error' ? '보내지 못했어요. 잠시 뒤 다시 시도해 주세요' : reason || '운영자만 읽을 수 있어요. 하루 5번까지 보낼 수 있어요';
  return <div className={wrap}>
    <Back model={model} />
    <Section id="s-feedback-form" label="문의 내용">
        <Setting name="종류">
          <SegmentedChoice label="종류" options={FEEDBACK_KINDS} value={kind} onPick={(next) => { setKind(next); edited(); }} grid columns={3} />
        </Setting>
        <Setting name="내용">
          <textarea className="input min-h-[44px] px-[12px] py-[10px] border border-line rounded-md bg-surface text-ink placeholder:text-ink-3 focus:outline-2 focus:outline-accent focus:outline-offset-[-1px] resize-none leading-[1.5] text-[15px]" rows={5} aria-label="내용" placeholder={FEEDBACK_HINT[kind]} value={body} aria-describedby="fb-count"
            onChange={(event) => { setBody(event.currentTarget.value); edited(); }} />
          <span id="fb-count" className={`counter [align-self:flex-end] text-[12px] tabular-nums ${over ? 'over text-danger' : body.length >= 450 ? 'text-ink-2' : 'text-ink-3'}`} aria-live="polite">{body.length}/{FEEDBACK_LIMIT}</span>
        </Setting>
        <Setting name="답장받을 메일" help="답장을 받으려면 적어 주세요. 적지 않아도 보낼 수 있어요">
          <input className={`${SETTINGS_INPUT} ${mailTouched && mailProblem ? 'border-danger' : ''}`} type="email" autoComplete="email" aria-label="답장받을 메일" placeholder="이메일 주소" value={email} aria-invalid={mailTouched && !!mailProblem}
            onBlur={() => setMailTouched(true)} onChange={(event) => { setEmail(event.currentTarget.value); edited(); }} />
          {mailTouched && mailProblem ? <p className="field-note error text-[14px] leading-[20px] text-danger m-0" role="alert">메일 주소 형식이 맞는지 확인해 주세요</p> : null}
        </Setting>
        {/* 보내기도 다른 설정 줄과 같은 모양이다: 이름과 설명은 왼쪽, 단추는 오른쪽. 안내(한도, 막힌 이유, 결과)는 단추 위아래가 아니라 이 줄의 설명 한 곳에서만 말한다. */}
        <Setting name="운영자에게 보내기" help={<span className={`${state === 'ok' ? 'font-semibold text-accent' : state === 'error' ? 'text-danger' : ''}`} role={state === 'error' ? 'alert' : 'status'}>{message}</span>}>
          <button type="button" className="solid-button [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] inline-flex items-center justify-center py-0 rounded-md border-0 bg-accent text-on-accent text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] min-h-[44px] px-4 disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60" disabled={blocked} onClick={() => { void submit(); }}>{state === 'sending' ? '보내고 있어요' : '보내기'}</button>
        </Setting>
    </Section>
    <MyFeedbackList key={model.userId} model={model} userId={model.userId} refresh={sentCount} />
    <p className="m-0 mt-[8px] text-[14px] leading-[20px] text-ink-2"><a className="inline-flex min-h-[44px] items-center text-accent underline" href="https://github.com/aniseongu/skku-notice-platform/issues" target="_blank" rel="noopener noreferrer">GitHub에도 남길 수 있어요<span className="visually-hidden"> (새 창으로 열려요)</span></a></p>
  </div>;
}

const CLUB_POST_STATE = {
  review: ['확인 중', 'text-ink-2'], open: ['올라감', 'text-accent'], edit_review: ['수정 확인 중', 'text-ink-2'],
  rejected: ['돌려보냄', 'text-danger'], closed: ['마감', 'text-ink-3'],
} as const;

const CLUB_POST_ROW = 'flex min-h-[48px] w-full items-center justify-between gap-[12px] py-[8px] text-left text-[15px] text-ink';

/** 내가 올린 글 한 줄: 제목(공개된 글은 누르면 상세) · 상태 · 고치기 · ⋯(마감·내리기). */
function MyClubPostRow({ app, post }: { app: AppController; post: MyClubPost }) {
  const [label, tone] = CLUB_POST_STATE[post.state];
  const reason = post.state === 'rejected' ? REJECT_REASONS.find(([id]) => id === post.reason)?.[1] : undefined;
  const title = <><span className="min-w-0 [overflow-wrap:anywhere]">{post.title}</span><span className={`shrink-0 text-[13px] ${tone}`}>{label}</span></>;
  const id = post.noticeId;
  return <li className="py-[4px]">
    {id ? <button type="button" className={`${CLUB_POST_ROW} [@media(hover:hover)]:hover:bg-hover active:bg-hover cursor-pointer rounded-sm border-0 bg-transparent px-0`} onClick={() => { void app.openMyClubPost(id); }}>{title}</button>
      : <div className={CLUB_POST_ROW}>{title}</div>}
    {reason ? <p className="m-0 text-[13px] leading-[19px] text-ink-2">{reason}{post.noticeId ? '. 앞 내용은 그대로 보여요' : ''}</p> : null}
    <div className="flex items-center">
      {post.state === 'closed' ? null : <button type="button" className={`${TEXT_BUTTON} -ml-[8px]`} onClick={() => app.openClubForm(post)}>고치기</button>}
      <MoreMenu actions={[
        ...(id && (post.state === 'open' || post.state === 'edit_review') ? [{ label: '마감', confirm: { question: '이 모집을 마감할까요?', label: '마감' }, run: () => app.closeClubPost(id) }] : []),
        { label: '내리기', confirm: { question: '이 글을 내릴까요?', label: '내리기' }, run: () => app.withdrawClub(post.ref) },
      ]} />
    </div>
  </li>;
}

/** 설정 › 동아리·학회: 알림 → 관심 동아리 → 볼 글 → 내가 올린 글. */
function ClubSettings({ model }: { model: SettingsModel }) {
  const app = model.clubDirectory;
  const clubs = model.clubBoards;
  const followCount = clubs?.followCount ?? 0;
  useEffect(() => { clubs?.loadFollowCount?.(); }, [!!clubs]);
  useEffect(() => { if (model.userId) void app?.loadClubPosts(); }, [model.userId, !!app]);
  const posts = app?.clubPosts;
  return <div className="settings px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    <Back model={model} />
    {!model.userId ? <Section id="s-club" label="동아리·학회"><LoginNote model={model} what="동아리·학회 설정" /></Section> : <>
      {clubs ? <Section id="s-club-notify" title="알림">
        <SwitchRow label="동아리·학회 모집 알림" description="교내 모든 동아리의 새 모집 글을 알려줘요" checked={clubs.campusNotify} disabled={model.loading} onChange={clubs.setCampusNotify} />
        {clubs.federation ? <SwitchRow label="연합 동아리 모집 알림" description="모든 외부 연합 동아리의 새 모집 글을 알려줘요" checked={clubs.federationNotify} disabled={model.loading} onChange={clubs.setFederationNotify} /> : null}
      </Section> : null}
      <Section id="s-club-follows" label="관심 동아리">
        <SettingsLink model={model} label="관심 동아리" help={followCount ? `${followCount}곳 · 모집 알림을 꺼도 운영진·블로그 글은 알려줘요` : '모집 알림을 꺼도 고른 동아리의 운영진·블로그 글은 알려줘요'} section="clubs" />
      </Section>
      {clubs?.hasFederation ? <Section id="s-club-view" title="볼 글">
        <SwitchRow label="외부 연합 동아리 받기" description="학교 밖 단체예요. 종교·정치 단체도 있어요" checked={clubs.federation} disabled={model.loading} onChange={clubs.setFederation} />
      </Section> : null}
      {app && posts && posts.status !== 'idle' && posts.status !== 'loading' ? <Section id="s-club-posts" title="내가 올린 글">
        {posts.status === 'error' ? <div className="flex flex-col items-start gap-[8px] py-[16px]">
          <p className="field-note error m-0 text-[14px] leading-[20px] text-danger" role="alert">내가 올린 글을 불러오지 못했어요</p>
          <button type="button" className={GHOST_BUTTON} onClick={() => { void app.loadClubPosts(); }}>다시 불러오기</button>
        </div> : !posts.rows.length ? <p className={SECTION_NOTE}>아직 올린 글이 없어요</p> : <ul className="rule-list m-0 grid list-none p-0">
          {posts.rows.map((post) => <MyClubPostRow key={post.ref} app={app} post={post} />)}
        </ul>}
      </Section> : null}
    </>}
  </div>;
}

const adminFrame = <div className="settings px-[var(--gutter)] pt-[16px] min-[720px]:px-[24px]" aria-busy="true" aria-label="불러오는 중"><span className={`${SKELETON_BAR} w-[60%]`} /></div>;

export function PlatformSettings({ model }: { model: SettingsModel }) {
  switch (model.section) {
    case 'notifications': return <Notifications model={model} />;
    case 'canvas': return <Canvas model={model} />;
    case 'keywords': return <Keywords model={model} />;
    case 'calendar': return <CalendarPage model={model} />;
    case 'profile': return <Profile model={model} />;
    case 'keys': return <Keys model={model} />;
    case 'feedback': return <Feedback model={model} />;
    case 'inbox': return model.inbox ? <InboxPage model={model.inbox} /> : <Overview model={model} />;
    case 'club': return <ClubSettings model={model} />;
    case 'clubs': return <div className="settings pb-[calc(var(--tabbar-h)+32px)] min-[720px]:pb-[48px]">{model.userId && model.clubDirectory ? <ClubDirectory app={model.clubDirectory} />
      : <div className="px-[var(--gutter)] min-[720px]:px-[24px]"><Section id="s-clubs" label="관심 동아리"><LoginNote model={model} what="관심 동아리" /></Section></div>}</div>;
    case 'explore': return model.explore ? <ExploreMapPage model={model.explore} /> : <Overview model={model} />;
    case 'admin': return !model.isAdmin && model.adminChecked === false && model.userId ? adminFrame : model.isAdmin && model.authClient && model.userId ? <Suspense fallback={adminFrame}><AdminConsole key={model.userId} client={model.authClient} userId={model.userId} onDenied={() => model.onAdminDenied?.()} /></Suspense> : <Overview model={model} />;
    case 'blocks': return model.questionBlocks ? <BlockedAuthors key={model.questionBlocks.key} model={model.questionBlocks} /> : <Overview model={model} />;
    default: return <Overview model={model} />;
  }
}

// 앱 셸이 설정 쪽을 정하고, 개별 화면은 React로 그린다(테스트가 model을 직접 넣을 수 있게 요소 경계를 둔다).
class PlatformSettingsElement extends HTMLElement {
  private root: Root | null = null;
  private current: SettingsModel | null = null;
  set model(value: SettingsModel) { this.current = value; this.renderReact(); }
  connectedCallback() { this.root = createRoot(this); this.renderReact(); }
  disconnectedCallback() { this.root?.unmount(); this.root = null; }
  private renderReact() { if (this.root && this.current) this.root.render(<PlatformSettings key={this.current.userId ?? 'guest'} model={this.current} />); }
}
customElements.define('platform-settings-screen', PlatformSettingsElement);
