import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css';
import './styles.css';
import './notice-app';
import { registerSW } from 'virtual:pwa-register';
import { startScrollMemory } from './scroll-memory';
import { authClient } from './auth';
import { startErrorReporting } from './error-report';

import { saveWorkerConfig } from './notice-prefetch';
import { LOGIN_IDLE_EVENT, markUpdateReady, safeToSwapSilently, setUpdatePhase, swapServiceWorker, updateAvailable, updatePhase, type SwapResult } from './app-update';
import { purgePrivateCaches } from './private-cache';

const root = document.getElementById('app');
if (!root) throw new Error('Application root is missing');
// Pages may already have rendered the public notice. Its custom element upgrades into the same React app.
if (!root.querySelector('notice-app')) root.append(document.createElement('notice-app'));

startErrorReporting();
startScrollMemory();
// 직접 새로고침(당겨서 새로고침 포함)도 업데이트로 다시 열 때와 같이 보던 탭·공지·스크롤을 남긴다. 저장분은 같은 주소·5분 안에서만 쓴다.
// bfcache로 보관되는 이동(persisted)은 문서가 그대로 살아 있으니 남기지 않는다.
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  try { (document.querySelector('notice-app') as unknown as { prepareReload?: () => boolean } | null)?.prepareReload?.(); } catch { /* 못 남기면 목록으로 열린다 */ }
});
void purgePrivateCaches();
if (authClient) saveWorkerConfig(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY);

// 폼마다 저장 여부가 다르므로 지금 남아 있는 입력으로 판단한다. 검색어는 화면 상태와 함께 복원한다.
const editFields = 'textarea, input, [contenteditable]';
const blockingSurfaces = '.onb, dialog[open], [aria-modal="true"]';
function editField(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const field = target.closest<HTMLElement>(editFields);
  if (!field || field.getAttribute('contenteditable') === 'false') return null;
  if (field.tagName === 'INPUT' && ['search', 'checkbox', 'radio', 'button', 'submit', 'reset', 'hidden', 'range', 'color'].includes((field as HTMLInputElement).type)) return null;
  return field;
}
const hasBlockingSurface = () => !!document.querySelector(blockingSurfaces);
const editingNow = () => hasBlockingSurface() || !!editField(document.activeElement)
  || Array.from(document.querySelectorAll<HTMLElement>(editFields)).some((element) => {
    const field = editField(element);
    if (!field) return false;
    return !!(field.tagName === 'INPUT' || field.tagName === 'TEXTAREA'
      ? (field as HTMLInputElement | HTMLTextAreaElement).value : field.textContent);
  });
let approved = false;
for (const type of ['input', 'change', 'focusin']) {
  window.addEventListener(type, (event) => {
    if (editField(event.target)) approved = false;
  }, { capture: true, passive: true });
}
// 입력이 없는 첫 설정이나 대화상자도 버튼을 누른 뒤 열리면 다시 확인한다.
const revokeForSurface = () => { if (hasBlockingSurface()) approved = false; };
new MutationObserver(revokeForSurface).observe(document.body, {
  subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'open', 'aria-modal'],
});
const canReloadApproved = () => { revokeForSurface(); return approved; };
const canReloadSilently = () => safeToSwapSilently(document.visibilityState, editingNow() || !!document.querySelector('[data-login="busy"]'), !!document.querySelector('[data-login="idle"]'));   // Google로 넘어가는 중이나 거절 안내가 뜬 동안은 숨어도 다시 열지 않는다

let reloadStarted = false;
const reloadOnce = (claimSilentSlot = false): boolean => {
  if (reloadStarted) return true;
  const app = document.querySelector('notice-app') as (HTMLElement & { prepareReload(): boolean }) | null;
  let saved = false;
  try { saved = app?.prepareReload() ?? false; } catch { /* 보던 화면을 기억하지 못하면 다시 열지 않는다 */ }
  if (!saved) return false;
  if (claimSilentSlot) {
    try { localStorage.setItem('silent-swap-at', String(Date.now())); } catch { /* 저장소를 못 쓰면 막지 않는다 */ }
  }
  reloadStarted = true;
  window.location.reload();
  return true;
};

// 기다리던 새 서비스 워커를 켜고 다시 연다(로직과 시험은 app-update.ts의 swapServiceWorker).
// 플러그인은 제어가 바뀔 때(controlling)만 다시 여는데, 처음 방문했거나 강력 새로고침으로 연 페이지는 서비스 워커의 제어를 받지 않아 그 이벤트가 오지 않는다(2026-11-13 재현).
let readyWhileBusy = false;
let missingChunk = false;
async function swapNow(userInitiated: boolean): Promise<void> {
  if (reloadStarted || updatePhase() === 'busy') return;
  readyWhileBusy = false;
  setUpdatePhase('busy');
  let result: SwapResult = 'deferred';
  try {
    result = await swapServiceWorker({
      getRegistration: () => navigator.serviceWorker?.getRegistration().catch(() => undefined) ?? Promise.resolve(undefined),
      onControllerChange: (listener) => { navigator.serviceWorker.addEventListener('controllerchange', listener); return () => navigator.serviceWorker.removeEventListener('controllerchange', listener); },
      canReload: () => userInitiated ? canReloadApproved() : canReloadSilently() && (missingChunk || silentSwapAllowed()),
      setTimer: (run, ms) => { const id = window.setTimeout(run, ms); return () => window.clearTimeout(id); },
      reload: () => reloadOnce(!userInitiated && !missingChunk),
    });
  } catch { /* 못 켰으면 아래에서 기다리거나 다시 묻는다 */ }
  if (result === 'reloaded') return;   // 다시 열리는 중이라 단추를 되돌리지 않는다
  setUpdatePhase('idle');
  markUpdateReady(askSwap);
  if (readyWhileBusy && canReloadApproved()) void swapNow(true);
}
const askSwap = () => { approved = true; void swapNow(true); };

function silentSwapAllowed(): boolean {
  const key = 'silent-swap-at';
  try {
    const last = Number(localStorage.getItem(key) ?? 0);
    if (Date.now() - last < 10 * 60_000) return false;
  } catch { /* 저장소를 못 쓰면 막지 않는다 */ }
  return true;
}

function trySilentSwap() {
  if (!reloadStarted && updatePhase() === 'idle' && updateAvailable() && canReloadSilently() && (missingChunk || silentSwapAllowed())) void swapNow(false);
}

function workerUpdateReady() {
  if (reloadStarted) return;
  if (updatePhase() === 'busy') { readyWhileBusy = true; return; }
  markUpdateReady(askSwap);
  if (canReloadApproved()) void swapNow(true);
  else trySilentSwap();
}

// prompt의 waiting과 controlling은 다른 탭의 워커 교체에도 올 수 있다. https://vite-pwa-org.netlify.app/guide/prompt-for-update.html · https://developer.chrome.com/docs/workbox/modules/workbox-window
registerSW({
  immediate: true,
  onNeedRefresh: workerUpdateReady,
  onNeedReload: workerUpdateReady,
  // 처음 열 때, 다시 돌아올 때, 한 시간마다 새 버전을 확인한다.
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
document.addEventListener('visibilitychange', trySilentSwap);
window.addEventListener(LOGIN_IDLE_EVENT, trySilentSwap);   // 새 버전을 먼저 찾고 로그인 화면이 나중에 뜬 경우

// 새 배포로 예전 조각 파일이 사라져 미리 불러오기가 실패하면 앱이 멈추지 않게 알림 줄로 다시 열기를 권한다.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  missingChunk = true;
  markUpdateReady(askSwap);   // 기다리는 새 워커가 있으면 같은 교체 함수를 쓴다
  trySilentSwap();
});

// iOS Safari는 터치 처리기가 있어야 :active(눌림 색)를 그린다. 탭 강조색은 껐으므로(base.css) 빈 처리기를 하나 둔다.
// https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/AdjustingtheTextSize/AdjustingtheTextSize.html
document.addEventListener('touchstart', () => {}, { passive: true });

// 터치 기기: 스크롤하는 동안에만 스크롤바를 보인다(styles/platform.css의 [data-scrolling]). 마우스는 :hover가 맡는다.
{
  const timers = new WeakMap<Element, number>();
  document.addEventListener('scroll', (event) => {
    const el = event.target;
    if (!(el instanceof HTMLElement)) return;
    el.setAttribute('data-scrolling', '');
    window.clearTimeout(timers.get(el));
    timers.set(el, window.setTimeout(() => el.removeAttribute('data-scrolling'), 900));
  }, { capture: true, passive: true });
}
