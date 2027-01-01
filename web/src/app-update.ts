// 새 서비스 워커는 설치 후 기다린다(registerType: 'prompt'). 업데이트 버튼을 누르거나 화면을 뒤로 보냈을 때 적용한다.
// 출처: https://vite-pwa-org.netlify.app/guide/prompt-for-update.html, https://vite.dev/guide/build#load-error-handling
type Listener = () => void;
const listeners = new Set<Listener>();
let apply: (() => void) | null = null;
let dismissed = false;
export type UpdatePhase = 'idle' | 'busy';
let phase: UpdatePhase = 'idle';

const emit = () => { for (const listener of listeners) listener(); };

/** 새 버전이 준비됐다. apply는 사용자가 누르면 실행한다(서비스 워커를 바꾸고 다시 연다). */
export function markUpdateReady(run: () => void): void {
  apply = run;
  dismissed = false;
  emit();
}

export function subscribeUpdate(listener: Listener): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function updateAvailable(): boolean { return apply !== null && !dismissed; }
export function updatePhase(): UpdatePhase { return phase; }
export function setUpdatePhase(next: UpdatePhase): void { if (phase !== next) { phase = next; emit(); } }
/** 진행 중에는 다시 눌러도 아무 일이 없다. 다시 열기가 시작된 뒤에는 idle로 돌아가지 않는다. */
export function applyUpdate(): void { if (phase !== 'busy') apply?.(); }
/** "나중에": 이번 방문 동안은 다시 묻지 않는다. 앱을 닫았다 열면 새 버전이 저절로 적용된다. */
export function dismissUpdate(): void { dismissed = true; emit(); }

/** 테스트용: 상태를 처음으로 돌린다. */
export function resetUpdate(): void { apply = null; dismissed = false; phase = 'idle'; listeners.clear(); }

// 앱 전환 시에도 hidden을 사용한다. https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event
// loginIdle: 로그인 화면에는 잃을 입력이 없고 업데이트 막대도 없어, 보이는 채로 바로 바꾼다(새로고침만으로는 옛 화면이 남는다, 2027-01-01 재현).
export function safeToSwapSilently(visibility: DocumentVisibilityState, editing: boolean, loginIdle = false): boolean {
  return (visibility === 'hidden' || loginIdle) && !editing;
}

/** 로그인 화면이 떠 있고 로그인 이동이나 거절 안내가 없을 때만 붙는 표지. main.ts가 읽는다. */
export const LOGIN_IDLE_EVENT = 'login-idle';

export const SWAP_WAIT_MS = 8000;

interface WorkerLike { state: string; postMessage(message: unknown): void; addEventListener(type: 'statechange', listener: () => void): void; removeEventListener(type: 'statechange', listener: () => void): void }
export interface SwapDeps {
  getRegistration(): Promise<{ waiting: WorkerLike | null } | undefined>;
  onControllerChange(listener: () => void): () => void;
  canReload(): boolean;
  setTimer(run: () => void, ms: number): () => void;
  reload(): boolean;
}
export type SwapResult = 'reloaded' | 'deferred';

/**
 * 기다리는 새 서비스 워커를 켜고 다시 연다. 이전 워커에 끝나지 않은 일이 있으면 켜지지 않고 waiting에 남는다(Chrome은 5분 뒤에야 강제로 켠다).
 * 켜지기 전에 다시 열면 이전 버전이 그대로 열리고 알림 줄이 또 뜨므로(2026-11-29 재현) 'deferred'로 돌려 다시 열지 않는다.
 * 등록 해제로 앞당기지 않는다: 알림 구독이 새로 만들어져 기다리던 알림이 사라진다(기기 등록 시각보다 앞선 글은 알리지 않는다).
 */
export async function swapServiceWorker(deps: SwapDeps): Promise<SwapResult> {
  const waiting = (await deps.getRegistration())?.waiting;
  if (!deps.canReload()) return 'deferred';
  if (!waiting) return deps.reload() ? 'reloaded' : 'deferred';
  const active = await new Promise<boolean>((resolve) => {
    const cleanups: Array<() => void> = [];
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      for (const clean of cleanups) clean();
      resolve(value);
    };
    const onState = () => { if (waiting.state === 'activated') finish(true); };
    cleanups.push(deps.onControllerChange(() => finish(true)));
    waiting.addEventListener('statechange', onState);
    cleanups.push(() => waiting.removeEventListener('statechange', onState));
    cleanups.push(deps.setTimer(() => finish(false), SWAP_WAIT_MS));
    try { waiting.postMessage({ type: 'SKIP_WAITING' }); }
    catch { finish(false); } // 사라진 워커에 보내지 못해도 구독과 타이머는 정리하고 다시 묻는다.
  });
  if (!active || !deps.canReload()) return 'deferred';
  return deps.reload() ? 'reloaded' : 'deferred';
}
