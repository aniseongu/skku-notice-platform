import { useSyncExternalStore } from 'react';
import { applyUpdate, dismissUpdate, subscribeUpdate, updateAvailable, updatePhase } from './app-update';

/** 목록과 상세를 밀지 않는 고정 알림 줄. */
export function UpdateBar() {
  const available = useSyncExternalStore(subscribeUpdate, updateAvailable, () => false);
  const phase = useSyncExternalStore(subscribeUpdate, updatePhase, () => 'idle' as const);
  if (!available) return null;
  // 아래 시트(알림 켜기·설치)가 열려 있는 동안은 알림 줄을 숨겨 한 화면에 질문 하나만 둔다. 시트가 닫히면 다시 보인다.
  return <div className="update-bar fixed bottom-[calc(var(--tabbar-h)+72px+env(safe-area-inset-bottom))] left-1/2 z-[4] flex w-max max-w-[calc(100%-32px)] [transform:translateX(-50%)] items-center gap-[8px] rounded-lg border border-[light-dark(color-mix(in_oklch,var(--on-toast)_30%,transparent),color-mix(in_oklch,var(--on-toast)_50%,transparent))] bg-toast py-[8px] pr-[8px] pl-[20px] text-[15px] leading-[22px] font-medium text-on-toast [box-shadow:var(--shadow-pop)] min-[720px]:bottom-[80px] [notice-app:has(.push-sheet)_&]:hidden max-[719px]:[notice-app:has(.install-banner)_&]:hidden" role="status">
    <span>{phase === 'busy' ? '업데이트하고 있어요' : '새 버전이 나왔어요'}</span>
    {phase === 'busy' ? null : <>
      <button type="button" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border-0 bg-on-toast px-[14px] text-[15px] font-semibold text-toast [@media(hover:hover)]:hover:opacity-85 active:opacity-85" onClick={applyUpdate}>업데이트</button>
      <button type="button" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border-0 bg-transparent px-[8px] text-[15px] font-normal text-on-toast/85 [@media(hover:hover)]:hover:bg-on-toast/10 active:bg-on-toast/10" onClick={dismissUpdate}>나중에</button>
    </>}
  </div>;
}
