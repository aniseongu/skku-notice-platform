// 안드로이드 휴대폰의 목록·설정 끝 튕김(사용자 요청, 2026-12-26). iOS는 기본 동작이라 손대지 않는다.
// 끝에 멈춘 상태에서 시작한 당기기만 받는다. 리스너는 모두 passive이고, 본문 칸에만 transform을 잠깐 주었다가 지운다.
import { useEffect } from 'react';

export const MAX_PULL = 60;
const RESISTANCE = 0.55;
const SLOP = 8;
const SETTLE_MS = 100;
const RETURN = { duration: 300, easing: 'cubic-bezier(.2,0,0,1)' };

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
    let start: { x: number; y: number; base: number } | null = null;
    let pulling = false;
    let offset = 0;
    let scrolledAt = -Infinity;
    let returning: Animation[] = [];

    // 끝에 있을 때만 브라우저의 늘어남 효과를 끈다(platform.css). 맨 위에서는 켜지 않아 당겨서 새로고침은 그대로다.
    const mark = () => { root.toggleAttribute('data-bottom-edge', enabled() && scrollY > 4 && atBottom()); };
    const onScroll = () => { scrolledAt = performance.now(); mark(); };

    const move = (y: number) => {
      offset = y;
      for (const element of targets) {
        if (y > 0) element.style.transform = `translate3d(0, ${-y}px, 0)`;
        else element.style.removeProperty('transform');
      }
    };
    const release = () => {
      start = null;
      pulling = false;
      const from = offset;
      if (!from) return;
      move(0);
      returning = targets.flatMap((element) => element.animate?.([{ transform: `translate3d(0, ${-from}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }], RETURN) ?? []);
    };
    /** 돌아가는 중이면 멈추고 지금 올라와 있는 거리를 돌려준다. */
    const catchReturn = () => {
      const running = returning.some((animation) => animation.playState === 'running');
      const current = running && targets[0] ? -new DOMMatrixReadOnly(getComputedStyle(targets[0]).transform).m42 : 0;
      returning.forEach((animation) => animation.cancel());
      returning = [];
      return current;
    };

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) { release(); return; }
      const held = catchReturn();
      start = null;
      pulling = false;
      mark();
      const main = event.target instanceof Element ? event.target.closest('main.list-pane') : null;
      // 방금까지 굴러가던 화면(관성)을 멈추려고 댄 손가락은 받지 않는다.
      if (!main || !enabled() || !atBottom() || performance.now() - scrolledAt < SETTLE_MS || blocked()
        || insideScroller(event.target as Element, main)) { move(0); return; }
      targets = movable(main);
      const { clientX: x, clientY: y } = event.touches[0];
      start = { x, y, base: unrubber(held) };
      move(held);
    };
    const onMove = (event: TouchEvent) => {
      if (!start) return;
      if (event.touches.length !== 1) { release(); return; }
      const dx = event.touches[0].clientX - start.x;
      const dy = start.y - event.touches[0].clientY;
      if (!pulling) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
        // 가로 밀기(뒤로 가기, 칩 넘기기)와 아래로 끌기는 브라우저에 맡긴다.
        if (Math.abs(dx) >= Math.abs(dy) || dy < 0) { release(); return; }
        pulling = true;
      }
      move(rubber(start.base + dy - SLOP));
    };

    const passive = { passive: true } as const;
    window.addEventListener('scroll', onScroll, passive);
    window.addEventListener('resize', mark, passive);
    window.addEventListener('touchstart', onStart, passive);
    window.addEventListener('touchmove', onMove, passive);
    window.addEventListener('touchend', release, passive);
    window.addEventListener('touchcancel', release, passive);
    // 스크롤 없이 목록 길이가 바뀌어도 끝 표시가 남지 않게 한다.
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(mark);
    sizes?.observe(document.body);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', mark);
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', release);
      window.removeEventListener('touchcancel', release);
      sizes?.disconnect();
      catchReturn();
      move(0);
      root.removeAttribute('data-bottom-edge');
    };
  }, []);
}
