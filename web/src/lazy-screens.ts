import { useEffect, useState, type ComponentType } from 'react';

// 첫 목록에 필요 없는 큰 화면(설정, 첫 설정)은 따로 받는다. 서비스 워커가 미리 저장하므로 두 번째 방문부터는 디스크에서 읽는다.
// 모듈은 한 번만 불러오고, 불러온 뒤에는 모든 화면이 같은 결과를 쓴다. 설정 요소는 불러온 뒤에 그려야 e2e와 컨트롤러가 요소에 model을 넣을 수 있다.
export type ScreenKind = 'settings' | 'onboarding';
const loaders: Record<ScreenKind, () => Promise<unknown>> = {
  settings: () => import('./platform-settings'),
  // 두 화면은 서로 가져오는 순환이 있어(설정 ↔ 게시판 요청 ↔ 첫 설정) 설정을 먼저 평가해야 한다. 첫 설정부터 들어가면 초기화 전 값을 읽는다.
  onboarding: () => import('./platform-settings').then(() => import('./onboarding')),
};
const loaded: Partial<Record<ScreenKind, true>> = {};
const pending: Partial<Record<ScreenKind, Promise<void>>> = {};

function load(kind: ScreenKind): Promise<void> {
  return (pending[kind] ??= loaders[kind]().then(
    () => { loaded[kind] = true; },
    (error) => { delete pending[kind]; throw error; }, // 네트워크 오류면 다음에 다시 시도한다
  ));
}

/** wanted가 참이 되는 순간 모듈을 불러오고, 다 오면 true. 이미 불러왔으면 처음부터 true라 다시 그릴 때 깜박이지 않는다. */
export function useScreenLoaded(kind: ScreenKind, wanted: boolean): boolean {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!wanted || loaded[kind]) return;
    let live = true;
    load(kind).then(() => { if (live) bump((n) => n + 1); }, (error) => { console.error('screen load failed', kind, error); });
    return () => { live = false; };
  }, [kind, wanted]);
  return !!loaded[kind];
}

/** 첫 목록이 그려진 뒤 한가할 때 미리 받아 둔다(설정·첫 설정을 열 때 기다리지 않게). 처음부터 설정 주소로 열면 바로 받는다. */
export function warmScreens(immediate: boolean): void {
  const run = () => { void load('settings').catch(() => {}); void preloadSavedReorder().catch(() => {}); };
  if (immediate) { run(); return; }
  const idle = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (idle) idle(run, { timeout: 500 }); else window.setTimeout(run, 500);
}

/** 순서 바꾸기 화면: 조각을 미리 받아 두고, 받은 뒤에는 Suspense 없이 바로 그린다(받는 동안 빈 틀이 비치지 않게). */
let savedReorderScreen: ComponentType<{ app: never; list: never }> | null = null;
export function preloadSavedReorder(): Promise<void> {
  return import('./saved-reorder').then((module) => { savedReorderScreen = module.default as unknown as typeof savedReorderScreen; });
}
export const loadedSavedReorder = () => savedReorderScreen;
