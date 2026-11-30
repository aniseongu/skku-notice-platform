import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css';
import './styles.css';
import './notice-app';
import { registerSW } from 'virtual:pwa-register';
import { startScrollMemory } from './scroll-memory';
import { authClient } from './auth';
import { saveWorkerConfig } from './notice-prefetch';
import { markUpdateReady, safeToSwapSilently, setUpdatePhase, swapServiceWorker, updatePhase, type SwapResult } from './app-update';

const root = document.getElementById('app');
if (!root) throw new Error('Application root is missing');
// Pages may already have rendered the public notice. Its custom element upgrades into the same React app.
if (!root.querySelector('notice-app')) root.append(document.createElement('notice-app'));

startScrollMemory();
if (authClient) saveWorkerConfig(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY);

// 처음 열고 아무것도 만지지 않은 동안만 새 버전을 조용히 바꾼다. 그 뒤에는 알림 줄로 묻고, 사용자가 누를 때만 바꾼다.
let interacted = false;
let touchedAt = 0;
let askedAt = 0;
const interactListeners = new Set<() => void>();
for (const type of ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart']) window.addEventListener(type, () => { interacted = true; touchedAt = performance.now(); for (const listener of [...interactListeners]) listener(); }, { capture: true, passive: true });

let reloadStarted = false;
const reloadOnce = () => {
  if (reloadStarted) return;
  reloadStarted = true;
  try { (document.querySelector('notice-app') as unknown as { prepareReload?: () => void } | null)?.prepareReload?.(); } catch { /* 보던 공지를 못 담아도 다시 연다 */ }
  window.location.reload();
};

// 기다리던 새 서비스 워커를 켜고 다시 연다(로직과 시험은 app-update.ts의 swapServiceWorker).
// 플러그인은 제어가 바뀔 때(controlling)만 다시 여는데, 처음 방문했거나 강력 새로고침으로 연 페이지는 서비스 워커의 제어를 받지 않아 그 이벤트가 오지 않는다(2026-11-13 재현).
async function swapNow(userInitiated: boolean): Promise<void> {
  if (reloadStarted || updatePhase() === 'busy') return;
  if (userInitiated) askedAt = performance.now();
  setUpdatePhase('busy');
  let result: SwapResult = 'deferred';
  try {
    result = await swapServiceWorker({
      getRegistration: () => navigator.serviceWorker?.getRegistration().catch(() => undefined) ?? Promise.resolve(undefined),
      onControllerChange: (listener) => { navigator.serviceWorker.addEventListener('controllerchange', listener); return () => navigator.serviceWorker.removeEventListener('controllerchange', listener); },
      onInteract: (listener) => { interactListeners.add(listener); return () => { interactListeners.delete(listener); }; },
      setTimer: (run, ms) => { const id = window.setTimeout(run, ms); return () => window.clearTimeout(id); },
      reload: reloadOnce,
    }, userInitiated);
  } catch { /* 못 켰으면 아래에서 기다리거나 다시 묻는다 */ }
  if (result === 'reloaded') return;   // 다시 열리는 중이라 단추를 되돌리지 않는다
  // 사용자가 눌렀는데 아직 안 켜졌으면 켜지는 순간(onNeedReload) 다시 연다. 조용한 교체였으면 알림 줄로 묻는다.
  if (userInitiated) setUpdatePhase('waiting');
  else { setUpdatePhase('idle'); markUpdateReady(askSwap); }
}
const askSwap = () => { void swapNow(true); };

function claimSilentSwap(): boolean {
  const key = 'silent-swap-at';
  try {
    const last = Number(localStorage.getItem(key) ?? 0);
    if (Date.now() - last < 10 * 60_000) return false;
    localStorage.setItem(key, String(Date.now()));
  } catch { /* 저장소를 못 쓰면 막지 않는다 */ }
  return true;
}

registerSW({
  immediate: true,
  // 기본 동작은 새 워커가 제어를 잡으면 무조건 다시 연다. 조용한 교체가 늦게 끝난 뒤 이용 중 화면이 갑자기 새로 열리지 않게 한다.
  onNeedReload() {
    // 누른 뒤 아무것도 만지지 않았으면 바로, 쓰던 중이면 입력을 잃지 않게 단추로 묻는다.
    if (updatePhase() === 'busy' || (updatePhase() === 'waiting' && touchedAt <= askedAt) || !interacted) reloadOnce();
    else markUpdateReady(askSwap);
  },
  onNeedRefresh() {
    // 조용한 교체는 10분에 한 번만 한다. 새 워커가 계속 대기 상태로 남는 기기(태블릿)에서 열 때마다 다시 열리는 반복을 막는다.
    if (safeToSwapSilently(performance.now(), interacted) && claimSilentSwap()) void swapNow(false);
    else markUpdateReady(askSwap);
  },
  // 새 배포를 열자마자 한 번, 그 뒤로는 화면에 돌아올 때와 한 시간마다 새 버전을 확인한다(찾으면 바꿔 끼우고 다시 연다).
  // 열 때 확인하지 않으면 배포 직후 첫 방문은 이전 화면에 머문다(실제로 확인함). 맨 처음에 하면 아직 아무것도 입력하기 전이라 다시 열어도 잃는 것이 없다.
  onRegisteredSW(_url, registration) {
    if (!registration) return;
    let last = Date.now();
    void registration.update().catch(() => { /* 오프라인이면 다음에 다시 본다 */ });
    const check = () => {
      if (Date.now() - last < 60_000) return;
      last = Date.now();
      void registration.update().catch(() => { /* 오프라인이면 다음에 다시 본다 */ });
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    window.setInterval(check, 60 * 60_000);
  },
});

// 새 배포로 예전 조각 파일이 사라져 미리 불러오기가 실패하면 앱이 멈추지 않게 알림 줄로 다시 열기를 권한다.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  markUpdateReady(askSwap);   // 기다리는 새 워커가 있으면 그 적용 콜백을 덮지 않고 같은 교체 함수를 쓴다
});
