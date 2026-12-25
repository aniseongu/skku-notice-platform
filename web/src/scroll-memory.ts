// 스크롤 위치는 이 탭에만 기억한다. 작은 화면은 창, 나머지는 목록과 상세 칸을 쓴다.
const KEY = 'scroll';
const PANES = ['.list-pane', '.detail-pane'] as const;
const WINDOW = 'window';
const LIMIT_MS = 4000;
const HIDE_MS = 1000;

type Positions = Record<string, number>;
export type ScrollSnapshot = { positions: Positions; surface: ReturnType<typeof surface> };
function surface() {
  if (document.querySelector('.is-settings')) return 'settings';
  if (document.querySelector('.reading')) return 'reading';
  return 'list';
}

export function captureScroll(): ScrollSnapshot {
  const positions: Positions = {};
  // 관리자 화면은 새로고침·업데이트 뒤에도 맨 위에서 시작한다(사용자 요청 2026-12-25).
  if (new URLSearchParams(location.search).get('section') === 'admin') return { positions, surface: surface() };
  for (const selector of PANES) {
    const pane = document.querySelector(selector);
    if (pane && pane.scrollTop > 0) positions[selector] = pane.scrollTop;
  }
  if (scrollY > 0) positions[WINDOW] = scrollY;
  return { positions, surface: surface() };
}

let savedForUpdate = false;
export function skipPagehideScroll(): void {
  savedForUpdate = true;
  // BFCache 복귀 뒤 남은 일반 기록이 다음 문서에서 업데이트용 복원을 취소하지 않게 한다.
  try { sessionStorage.removeItem(KEY); } catch { /* 저장소를 못 쓰면 일반 기록도 읽지 못한다 */ }
}

export function startScrollMemory(): void {
  addEventListener('pagehide', () => {
    if (savedForUpdate) return;
    try { sessionStorage.setItem(KEY, JSON.stringify(captureScroll())); } catch { /* 저장소를 못 쓰면 기억하지 않는다 */ }
  });
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    sessionStorage.removeItem(KEY);
    if (!saved) return;
    const positions = Object.fromEntries(Object.entries(saved.positions ?? saved).filter(([key, top]) =>
      (key === WINDOW || PANES.some((pane) => pane === key)) && typeof top === 'number' && Number.isFinite(top) && top > 0)) as Positions;
    restoreScroll(positions, saved.surface, false);
  } catch { /* 저장소를 못 쓰거나 이전 값이 잘못됐으면 기본 위치를 쓴다 */ }
}

export function restoreUpdateScroll(snapshot: ScrollSnapshot): void {
  restoreScroll(snapshot.positions, snapshot.surface, true);
}

export function restoreListScroll(top: number, restored?: () => void): void {
  restoreScroll({ [innerWidth < 720 ? WINDOW : '.list-pane']: top }, 'list', false, restored);
}

let cancelRestore: (() => void) | undefined;
export function cancelScrollRestore(): void { cancelRestore?.(); }

function restoreScroll(positions: Positions, expectedSurface: string | undefined, updating: boolean, restored?: () => void): void {
  const entries = Object.entries(positions);
  if (!entries.length) return;
  cancelScrollRestore();
  const app = updating ? document.querySelector<HTMLElement & { reloadNoticePending?: boolean }>('notice-app') : null;
  // 본문이나 목록이 아직 짧을 때 맨 위를 먼저 보여 주지 않는다. 스크롤과 노출을 같은 프레임에 처리한다.
  app?.classList.add('invisible');
  const reveal = () => app?.classList.remove('invisible');
  const revealTimer = app ? setTimeout(reveal, HIDE_MS) : undefined;
  const nativeMode = history.scrollRestoration;
  if (WINDOW in positions) history.scrollRestoration = 'manual';
  const needsBody = updating && (expectedSurface === 'reading' || '.detail-pane' in positions);
  const events = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
  let frame = 0;
  const finish = () => {
    cancelAnimationFrame(frame);
    reveal();
    clearTimeout(revealTimer);
    if (WINDOW in positions) history.scrollRestoration = nativeMode;
    for (const type of events) removeEventListener(type, finish, { capture: true });
    cancelRestore = undefined;
  };
  cancelRestore = finish;
  for (const type of events) addEventListener(type, finish, { capture: true, passive: true });
  let until: number | undefined;
  const step = (now: number) => {
    // 백그라운드 탭에서는 프레임이 멈출 수 있어 첫 복원 프레임부터 기다린다.
    until ??= now + LIMIT_MS;
    const matches = !expectedSurface || expectedSurface === surface();
    const bodyReady = !needsBody || document.querySelector('.reading notice-detail-screen:not([aria-busy="true"]) .detail-title, .detail-pane notice-detail-screen:not([aria-busy="true"]) .detail-title');
    // 본문 대기가 끝나 목록으로 돌아왔으면, 예전 위치에 닿지 않아도 목록을 먼저 보여 준다.
    const listReady = document.querySelector('notice-rows-screen, .list[aria-busy="false"], .is-settings');
    // 상세 제목은 로딩 중에도 있으므로 실제 위치를 맞추거나 1초가 지날 때까지 가린다.
    const detailPresent = document.querySelector('.reading, .detail-pane notice-detail-screen');
    if (listReady && !app?.reloadNoticePending && (!needsBody || !detailPresent)) reveal();
    const targets = entries.map(([key, top]) => ({ top, element: key === WINDOW ? document.scrollingElement : document.querySelector(key) }));
    const ready = matches && bodyReady && targets.every(({ top, element }) => element && element.scrollHeight - element.clientHeight >= top - 1);
    if (ready || now >= until) {
      if (matches) for (const { top, element } of targets) element?.scrollTo({ top, behavior: 'instant' });
      finish();
      if (matches) restored?.();
      return;
    }
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
}
