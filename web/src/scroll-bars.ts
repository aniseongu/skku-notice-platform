// 휴대폰 목록에서 아래로 내리면 위 막대가 물러나고, 조금만 올려도 바로 돌아온다(Safari 도구 막대와 비슷한 동작). 아래 탭 막대는 늘 보인다.
// 상태는 <html data-bars>에만 적고 모양은 CSS의 translate가 맡는다. 목록의 자리와 높이는 바뀌지 않는다.
// 숨기기는 손가락이나 휠로 직접 스크롤한 뒤에만 한다. 앱이 위치를 되살리거나 옮기는 스크롤로는 숨지 않는다.
import { useEffect, useRef } from 'react';

export type Bars = 'top' | 'float' | 'hidden';
export interface BarState { bars: Bars; y: number; travel: number }

/** 이 안쪽(목록 맨 위)에서는 늘 보인다. */
export const TOP_ZONE = 96;
/** 이만큼 내려가면 숨고, */
export const HIDE_AFTER = 24;
/** 이만큼만 올려도 돌아온다. */
export const SHOW_AFTER = 8;

export function nextBars(prev: BarState, scrollY: number, max: number, canHide: boolean): BarState {
  // 고무줄 튕김은 범위를 벗어난 값으로 오므로 범위 안으로 자른다.
  const y = Math.min(Math.max(scrollY, 0), Math.max(max, 0));
  let delta = y - prev.y;
  // 맨 아래에서 튕기거나 브라우저 막대 때문에 화면 높이가 바뀌어 위로 밀린 것은 올린 것으로 보지 않는다.
  if (delta < 0 && y >= max - 1) delta = 0;
  const travel = delta === 0 ? prev.travel : Math.sign(delta) === Math.sign(prev.travel) ? prev.travel + delta : delta;
  const shown: Bars = y > 4 ? 'float' : 'top';
  let bars: Bars = prev.bars === 'hidden' ? 'hidden' : shown;
  if (y <= TOP_ZONE || travel <= -SHOW_AFTER) bars = shown;
  else if (travel >= HIDE_AFTER && canHide) bars = 'hidden';
  return { bars, y, travel };
}

const HIDE = 'bars:hide';
/** 물러난 상태로 떠났던 목록에 돌아왔을 때 다시 물린다. */
export function hideBars(): void { window.dispatchEvent(new Event(HIDE)); }

const HOLD = 'bars:hold';
/** 앱이 곧 옮기는 스크롤로는 막대가 바뀌지 않게 한다. */
export function holdBars(): void { window.dispatchEvent(new Event(HOLD)); }

/** `locked`인 동안은 숨기지 않는다. `resetKey`가 바뀌면(탭, 상세, 거르기) 다시 보인다. */
export function useScrollBars(locked: boolean, resetKey: string): void {
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const reset = useRef(() => {});

  useEffect(() => {
    const root = document.documentElement;
    let state: BarState = { bars: 'top', y: 0, travel: 0 };
    let armed = false;
    const apply = (next: BarState) => {
      state = next;
      if (root.dataset.bars !== next.bars) root.dataset.bars = next.bars;
    };
    const show = () => {
      armed = false;
      const y = Math.max(window.scrollY, 0);
      apply({ bars: y > 4 ? 'float' : 'top', y, travel: 0 });
    };
    reset.current = show;
    const hide = () => {
      const y = Math.max(window.scrollY, 0);
      if (!lockedRef.current && y > TOP_ZONE) apply({ bars: 'hidden', y, travel: 0 });
    };
    window.addEventListener(HIDE, hide);
    const arm = () => { armed = true; };
    const hold = () => { armed = false; };
    window.addEventListener(HOLD, hold);
    const onScroll = () => {
      const typing = document.activeElement?.matches('input:not([type=checkbox]):not([type=radio]), textarea, select');
      const canHide = armed && !lockedRef.current && !typing
        && !document.querySelector('dialog[open], [role="dialog"], .navigation-head :focus-visible');
      apply(nextBars(state, window.scrollY, root.scrollHeight - window.innerHeight, canHide));
    };
    // 키보드로 옮겨 다닐 때는 막대를 보이고, 초점을 따라 저절로 스크롤해도 숨기지 않는다.
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Tab') show(); };
    show();
    const passive = { passive: true } as const;
    window.addEventListener('scroll', onScroll, passive);
    window.addEventListener('wheel', arm, passive);
    window.addEventListener('touchmove', arm, passive);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener(HIDE, hide);
      window.removeEventListener(HOLD, hold);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('wheel', arm);
      window.removeEventListener('touchmove', arm);
      window.removeEventListener('keydown', onKey);
      delete root.dataset.bars;
    };
  }, []);

  useEffect(() => { reset.current(); }, [resetKey, locked]);
}
