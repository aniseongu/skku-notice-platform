// 빠른 두 번 누름의 두 번째를 가리는 판정. "전체 보기"와 창 닫기(overlay-sheet)가 같이 쓴다.
export type PressEvent = { detail: number; clientX: number; clientY: number };
export type Press = { x: number; y: number; at: number };
export const REPEAT_MS = 500;

/** 키보드로 누른 것(detail 0)은 같은 자리를 다시 누를 일이 없어 기억하지 않는다. */
export function pressOf(event: PressEvent): Press | null {
  return event.detail ? { x: event.clientX, y: event.clientY, at: performance.now() } : null;
}

/** 0.5초(운영체제 기본 두 번 누르기 간격) 안, 40px(눌림 최소 44px) 안. 그 밖의 누름은 막지 않는다. */
export function isRepeatPress(press: Press | null, event: PressEvent): boolean {
  return !!press && event.detail > 0 && performance.now() - press.at < REPEAT_MS && Math.hypot(event.clientX - press.x, event.clientY - press.y) < 40;
}
