import { useSyncExternalStore } from 'react';
import { applyUpdate, dismissUpdate, subscribeUpdate, updateAvailable, updatePhase } from './app-update';

/** 새 버전이 나왔다는 알림 줄. 화면을 가리지 않고, 누르기 전에는 아무것도 바뀌지 않는다. */
export function UpdateBar() {
  const available = useSyncExternalStore(subscribeUpdate, updateAvailable, () => false);
  const phase = useSyncExternalStore(subscribeUpdate, updatePhase, () => 'idle' as const);
  if (!available) return null;
  return <div className="update-bar fixed bottom-[calc(var(--tabbar-h)+72px+env(safe-area-inset-bottom))] left-1/2 z-[4] flex w-max max-w-[calc(100%-32px)] [transform:translateX(-50%)] items-center gap-[12px] rounded-lg bg-toast py-[8px] pr-[12px] pl-[20px] text-[15px] leading-[22px] font-medium text-on-toast [box-shadow:var(--shadow-pop)] min-[720px]:bottom-[80px]" role="status">
    <span>{phase === 'busy' ? '업데이트하고 있어요' : phase === 'waiting' ? '잠시 뒤 저절로 바뀌어요' : '새 버전이 나왔어요'}</span>
    {phase === 'busy' ? null : <>
      {phase === 'waiting' ? null : <button type="button" className="inline-flex min-h-[44px] items-center border-0 bg-transparent px-[4px] text-[15px] font-semibold text-on-toast underline [@media(hover:hover)]:hover:opacity-80 active:opacity-80" onClick={applyUpdate}>업데이트</button>}
      <button type="button" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center border-0 bg-transparent px-[4px] text-[15px] text-on-toast [@media(hover:hover)]:hover:opacity-80 active:opacity-80" onClick={dismissUpdate}>{phase === 'waiting' ? '닫기' : '나중에'}</button>
    </>}
  </div>;
}
