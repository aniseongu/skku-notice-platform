// 안드로이드 휴대폰의 목록·설정 끝 튕김(사용자 요청, 2026-12-26). iOS는 기본 동작이라 손대지 않는다.
// 손가락이 끝에 닿은 자리부터 당김을 세고, 손을 뗀 뒤 관성으로 닿으면 속도만큼 한 번 튕긴다. 리스너는 모두 passive이고, 본문 칸에만 transform을 잠깐 주었다가 지운다.
import { useEffect } from 'react';

export const MAX_PULL = 60;
const RESISTANCE = 0.55;
const SLOP = 8;
const EASE = 'cubic-bezier(.2,0,0,1)';
const RETURN = { duration: 300, easing: EASE };
/** 관성 튕김의 최대 높이(px)와, 이보다 느리게(px/ms) 닿으면 움직이지 않는 속도. */
export const MAX_BOUNCE = 24;
const MIN_SPEED = 0.3;
/** 손을 뗀 뒤 이 시간 안에 이어지는 스크롤만 관성으로 본다(ms). */
const FLING_GAP = 100;

/** 당긴 거리 → 따라 올라오는 거리. 멀리 당길수록 덜 따라오고 MAX_PULL을 넘지 않는다. */
export function rubber(distance: number): number {
  if (distance <= 0) return 0;
  return (MAX_PULL * RESISTANCE * distance) / (MAX_PULL + RESISTANCE * distance);
}
/** 돌아가는 도중에 다시 잡았을 때, 지금 위치에 해당하는 당긴 거리. */
export function unrubber(offset: number): number {
  const y = Math.min(Math.max(offset, 0), MAX_PULL - 1);
  return (MAX_PULL * y) / (RESISTANCE * (MAX_PULL - y));
}
/** 끝에 닿은 속도(px/ms) → 튕기는 높이(px). */
export function bouncePeak(speed: number): number {
  return Math.min(MAX_BOUNCE, Math.max(0, speed - MIN_SPEED) * 10);
}
export function isIos(userAgent: string, platform: string, touchPoints: number): boolean {
  return /iPad|iPhone|iPod/.test(userAgent) || (platform === 'MacIntel' && touchPoints > 1);
}

const enabled = () => matchMedia('(max-width: 719px)').matches && !matchMedia('(prefers-reduced-motion: reduce)').matches
  && !isIos(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);
const atBottom = () => {
  const max = document.documentElement.scrollHeight - innerHeight;
  return max > 4 && scrollY >= max - 3;   // 화면 배율에 따라 끝에서도 1~2px 모자랄 수 있다.
};
/** 창·첫 설정·읽기 화면·선택 중(바닥 단추)에는 뒤 목록을 움직이지 않는다. */
const blocked = () => !!document.querySelector('dialog[open], [aria-modal="true"], [role="dialog"], .onb, main.list-pane .reading, main.list-pane .select-options');
/** 손가락 아래에 따로 스크롤되는 칸(펼친 고르기 목록 등)이 있으면 그 칸에 맡긴다. */
function insideScroller(target: Element, stop: Element): boolean {
  for (let node: Element | null = target; node && node !== stop; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return true;
  }
  return false;
}
/** 위 막대(sticky)와 fixed 요소를 뺀 본문 칸. 상자가 없는 감싸개(contents, inline)는 안으로 들어간다. */
function movable(parent: Element, out: HTMLElement[] = []): HTMLElement[] {
  for (const child of parent.children) {
    if (!(child instanceof HTMLElement) || child.matches('.navigation-head, dialog, [hidden]')) continue;
    const { display, position } = getComputedStyle(child);
    if (display === 'contents' || display === 'inline') movable(child, out);
    else if (display !== 'none' && position !== 'fixed' && position !== 'sticky') out.push(child);
  }
  return out;
}

export function useBottomBounce(): void {
  useEffect(() => {
    const root = document.documentElement;
    let targets: HTMLElement[] = [];
    // 손가락 하나의 제스처. anchor는 당김을 세기 시작한 손가락 높이이고, 끝에 닿기 전에는 null이다.
    let touch: { main: Element; x: number; y: number; lastY: number; movedAt: number; vertical: boolean; anchor: number | null; base: number; slop: number } | null = null;
    // 위로 밀고 손을 뗀 뒤 이어지는 스크롤. 손가락에서 이어진 것만 튕기므로 프로그램 스크롤은 여기에 들어오지 않는다.
    let fling: { y: number; at: number; speed: number; height: number } | null = null;
    let offset = 0;
    let returning: Animation[] = [];

    // 끝에 있을 때만 브라우저의 늘어남 효과를 끈다(platform.css). 맨 위에서는 켜지 않아 당겨서 새로고침은 그대로다.
    const mark = () => { root.toggleAttribute('data-bottom-edge', enabled() && scrollY > 4 && atBottom()); };

    const move = (y: number) => {
      offset = y;
      for (const element of targets) {
        if (y > 0) element.style.transform = `translate3d(0, ${-y}px, 0)`;
        else element.style.removeProperty('transform');
      }
    };
    const at = (y: number) => ({ transform: `translate3d(0, ${-y}px, 0)` });
    const release = () => {
      touch = null;
      const from = offset;
      if (!from) return;
      move(0);
      returning = targets.flatMap((element) => element.animate?.([at(from), at(0)], RETURN) ?? []);
    };
    /** 돌아가는 중이면 멈추고 지금 올라와 있는 거리를 돌려준다. */
    const catchReturn = () => {
      const running = returning.some((animation) => animation.playState === 'running');
      const current = running && targets[0] ? -new DOMMatrixReadOnly(getComputedStyle(targets[0]).transform).m42 : 0;
      returning.forEach((animation) => animation.cancel());
      returning = [];
      return current;
    };
    const bounce = (main: Element, peak: number) => {
      catchReturn();
      targets = movable(main);
      returning = targets.flatMap((element) => element.animate?.([{ ...at(0), easing: 'ease-out' }, { ...at(peak), offset: 0.35, easing: EASE }, at(0)], { duration: 300 }) ?? []);
    };

    const onScroll = () => {
      mark();
      if (!fling) return;
      const now = performance.now();
      const elapsed = now - fling.at;
      const step = scrollY - fling.y;
      // 끊긴 스크롤, 되돌아가는 스크롤, 목록 길이가 바뀐 경우는 관성이 아니다.
      if (elapsed > FLING_GAP || step < 0 || root.scrollHeight !== fling.height) { fling = null; return; }
      const speed = step / Math.max(elapsed, 8);
      if (!atBottom()) { fling = { ...fling, y: scrollY, at: now, speed }; return; }
      // 마지막 한 걸음은 끝에서 잘리므로 바로 앞 속도와 견준다.
      const peak = bouncePeak(Math.max(speed, fling.speed));
      fling = null;
      const main = document.querySelector('main.list-pane');
      if (peak >= 1 && main && enabled() && !blocked()) bounce(main, peak);
    };
    const cancelFling = () => { fling = null; };

    const onStart = (event: TouchEvent) => {
      fling = null;
      if (event.touches.length !== 1) { release(); return; }
      const held = catchReturn();
      touch = null;
      mark();
      const main = event.target instanceof Element ? event.target.closest('main.list-pane') : null;
      if (!main || !enabled() || blocked() || insideScroller(event.target as Element, main)) { move(0); return; }
      const { clientX: x, clientY: y } = event.touches[0];
      touch = { main, x, y, lastY: y, movedAt: performance.now(), vertical: false, anchor: null, base: 0, slop: SLOP };
      if (atBottom()) {
        targets = movable(main);
        touch.anchor = y;
        touch.base = unrubber(held);
      }
      move(touch.anchor === null ? 0 : held);
    };
    const onMove = (event: TouchEvent) => {
      if (!touch) return;
      if (event.touches.length !== 1) { release(); return; }
      const { clientX: x, clientY: y } = event.touches[0];
      const up = y < touch.lastY;
      if (y !== touch.lastY) touch.movedAt = performance.now();
      touch.lastY = y;
      if (!touch.vertical) {
        const dx = x - touch.x;
        const dy = touch.y - y;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
        // 가로 밀기(뒤로 가기, 칩 넘기기)는 브라우저에 맡긴다.
        if (Math.abs(dx) >= Math.abs(dy)) { release(); return; }
        touch.vertical = true;
      }
      // 되돌아 내리거나 끝에서 벗어나면 당김을 접고, 다시 닿을 때를 기다린다.
      if (touch.anchor !== null && (y > touch.anchor || !atBottom())) { move(0); touch.anchor = null; }
      if (touch.anchor === null) {
        // 같은 드래그로 끝에 닿으면 그 자리부터 센다(앞서 움직인 거리는 빼서 튀지 않는다).
        if (up && atBottom()) { targets = movable(touch.main); Object.assign(touch, { anchor: y, base: 0, slop: 0 }); }
        return;
      }
      move(rubber(touch.base + touch.anchor - y - touch.slop));
    };
    const onEnd = () => {
      // 위로 밀던 손가락을 멈추지 않고 뗐고 아직 끝이 아니면 관성으로 닿는지 지켜본다.
      const now = performance.now();
      if (touch?.vertical && touch.lastY < touch.y && now - touch.movedAt < FLING_GAP && !atBottom()) fling = { y: scrollY, at: now, speed: 0, height: root.scrollHeight };
      release();
    };
    const passive = { passive: true } as const;
    window.addEventListener('scroll', onScroll, passive);
    window.addEventListener('resize', mark, passive);
    window.addEventListener('touchstart', onStart, passive);
    window.addEventListener('touchmove', onMove, passive);
    window.addEventListener('touchend', onEnd, passive);
    window.addEventListener('touchcancel', release, passive);
    window.addEventListener('wheel', cancelFling, passive);
    window.addEventListener('keydown', cancelFling);
    window.addEventListener('popstate', cancelFling);
    // 스크롤 없이 목록 길이가 바뀌어도 끝 표시가 남지 않게 한다.
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(mark);
    sizes?.observe(document.body);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', mark);
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', release);
      window.removeEventListener('wheel', cancelFling);
      window.removeEventListener('keydown', cancelFling);
      window.removeEventListener('popstate', cancelFling);
      sizes?.disconnect();
      catchReturn();
      move(0);
      root.removeAttribute('data-bottom-edge');
    };
  }, []);
}
