// 이용 중에 새 버전이 나와도 화면을 갑자기 바꾸지 않는다. 새 서비스 워커는 설치만 하고 기다리며(registerType: 'prompt'),
// 사용자가 "업데이트"를 눌렀을 때만 바꿔 끼운다. 입력 중이던 글(문의, 첫 설정)을 잃지 않게 하려는 것이다.
// 출처: https://vite-pwa-org.netlify.app/guide/prompt-for-update.html, https://vite.dev/guide/build#load-error-handling
type Listener = () => void;
const listeners = new Set<Listener>();
let apply: (() => void) | null = null;
let dismissed = false;
export type UpdatePhase = 'idle' | 'busy' | 'waiting';
let phase: UpdatePhase = 'idle';

const emit = () => { for (const listener of listeners) listener(); };

/** 새 버전이 준비됐다. apply는 사용자가 누르면 실행한다(서비스 워커를 바꾸고 다시 연다). */
export function markUpdateReady(run: () => void): void {
  apply = run;
  dismissed = false;
  if (phase === 'waiting') phase = 'idle';   // 새로 알릴 일이 생겼으면 단추를 다시 보인다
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

/** 처음 열고 아직 아무것도 만지지 않았으면 안전하게 바로 바꿔도 된다(잃을 입력이 없다). */
export function safeToSwapSilently(now: number, interacted: boolean, windowMs = 15_000): boolean {
  return !interacted && now < windowMs;
}

export const SWAP_WAIT_MS = 8000;

interface WorkerLike { state: string; postMessage(message: unknown): void; addEventListener(type: 'statechange', listener: () => void): void; removeEventListener(type: 'statechange', listener: () => void): void }
export interface SwapDeps {
  getRegistration(): Promise<{ waiting: WorkerLike | null } | undefined>;
  onControllerChange(listener: () => void): () => void;
  /** 사용자가 화면을 만지면 부른다. 조용한 교체를 기다리는 동안에만 쓴다. */
  onInteract(listener: () => void): () => void;
  setTimer(run: () => void, ms: number): () => void;
  reload(): void;
}
export type SwapResult = 'reloaded' | 'deferred';

/**
 * 기다리는 새 서비스 워커를 켜고 다시 연다. 이전 워커에 끝나지 않은 일이 있으면 켜지지 않고 waiting에 남는다(Chrome은 5분 뒤에야 강제로 켠다).
 * 켜지기 전에 다시 열면 이전 버전이 그대로 열리고 알림 줄이 또 뜨므로(2026-11-29 재현) 'deferred'로 돌려 다시 열지 않는다.
 * 등록 해제로 앞당기지 않는다: 알림 구독이 새로 만들어져 기다리던 알림이 사라진다(기기 등록 시각보다 앞선 글은 알리지 않는다).
 */
export async function swapServiceWorker(deps: SwapDeps, userInitiated: boolean): Promise<SwapResult> {
  const waiting = (await deps.getRegistration())?.waiting;
  if (!waiting) { deps.reload(); return 'reloaded'; }
  const active = await new Promise<boolean>((resolve) => {
    const cleanups: Array<() => void> = [];
    const finish = (value: boolean) => { for (const clean of cleanups) clean(); resolve(value); };
    const onState = () => { if (waiting.state === 'activated') finish(true); };
    cleanups.push(deps.onControllerChange(() => finish(true)));
    waiting.addEventListener('statechange', onState);
    cleanups.push(() => waiting.removeEventListener('statechange', onState));
    cleanups.push(deps.setTimer(() => finish(false), SWAP_WAIT_MS));
    if (!userInitiated) cleanups.push(deps.onInteract(() => finish(false)));
    waiting.postMessage({ type: 'SKIP_WAITING' });
  });
  if (!active) return 'deferred';
  deps.reload();
  return 'reloaded';
}
