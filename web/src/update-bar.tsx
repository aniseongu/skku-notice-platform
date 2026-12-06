import { useEffect, useState, useSyncExternalStore } from 'react';
import { applyUpdate, dismissUpdate, subscribeUpdate, updateAvailable, updatePhase } from './app-update';

const SHEETS = '.push-sheet, .install-banner';

/** 휴대폰에서 아래 시트가 떠 있으면 그 높이만큼 올려 시트 뒤에 가려지지 않게 한다(PC는 시트가 오른쪽 카드라 겹치지 않는다). */
function useSheetLift(active: boolean): number {
  const [lift, setLift] = useState(0);
  useEffect(() => {
    if (!active) return;
    const phone = matchMedia('(max-width: 719px)');
    let watched: Element | null = null;
    const resize = new ResizeObserver(() => measure());
    function measure() {
      const sheet = document.querySelector(SHEETS);
      if (sheet !== watched) { if (watched) resize.unobserve(watched); if (sheet) resize.observe(sheet); watched = sheet; }
      setLift(phone.matches && sheet ? Math.round(sheet.getBoundingClientRect().height) : 0);
    }
    const watch = new MutationObserver(measure);
    watch.observe(document.body, { childList: true, subtree: true });
    phone.addEventListener('change', measure);
    measure();
    return () => { watch.disconnect(); resize.disconnect(); phone.removeEventListener('change', measure); };
  }, [active]);
  return active ? lift : 0;
}

/** 목록과 상세를 밀지 않는 고정 알림 줄. */
export function UpdateBar() {
  const available = useSyncExternalStore(subscribeUpdate, updateAvailable, () => false);
  const phase = useSyncExternalStore(subscribeUpdate, updatePhase, () => 'idle' as const);
  const lift = useSheetLift(available);
  if (!available) return null;
  return <div style={lift ? { '--bar-bottom': `${lift + 12}px` } as React.CSSProperties : undefined} className="update-bar fixed bottom-[var(--bar-bottom,calc(var(--tabbar-h)+72px+env(safe-area-inset-bottom)))] left-1/2 z-[4] flex w-max max-w-[calc(100%-32px)] [transform:translateX(-50%)] items-center gap-[12px] rounded-lg border border-line bg-toast py-[8px] pr-[12px] pl-[20px] text-[15px] leading-[22px] font-medium text-on-toast [box-shadow:var(--shadow-pop)] min-[720px]:bottom-[80px]" role="status">
    <span>{phase === 'busy' ? '업데이트하고 있어요' : '새 버전이 나왔어요'}</span>
    {phase === 'busy' ? null : <>
      <button type="button" className="inline-flex min-h-[44px] items-center border-0 bg-transparent px-[4px] text-[15px] font-semibold text-on-toast underline [@media(hover:hover)]:hover:opacity-80 active:opacity-80" onClick={applyUpdate}>업데이트</button>
      <button type="button" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center border-0 bg-transparent px-[4px] text-[15px] text-on-toast [@media(hover:hover)]:hover:opacity-80 active:opacity-80" onClick={dismissUpdate}>나중에</button>
    </>}
  </div>;
}
