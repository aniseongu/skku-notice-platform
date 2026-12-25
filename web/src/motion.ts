// 휴대폰의 iOS식 움직임. transform·opacity만 쓰고 끝나면 아무 것도 남기지 않는다(목록 자리·스크롤·입력에 영향 없음).
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const phoneMotion = () => matchMedia('(max-width: 719px)').matches && !reduced();
const EASE = 'cubic-bezier(.32,.72,0,1)';

let listLeftAt = -Infinity;
let goingBack = false;

/** 목록이 화면에서 빠진 때. 바로 이어서 상세가 뜨면 목록에서 들어온 것이다. */
export function leaveList(): void { listLeftAt = performance.now(); }
/** 상세의 뒤로 단추를 눌렀을 때. 기기의 뒤로 밀기는 브라우저가 이미 움직여 주므로 부르지 않는다. */
export function markBack(): void { goingBack = true; }

const slide = (element: Element | null, from: string) => {
  element?.animate?.([{ transform: `translateX(${from})` }, { transform: 'translateX(0)' }], { duration: 250, easing: EASE });
};
export function enterDetail(element: Element | null): void {
  if (performance.now() - listLeftAt < 200 && phoneMotion()) slide(element, '100%');
}
export function enterList(element: Element | null): void {
  if (goingBack && phoneMotion()) slide(element, '-24%');
  goingBack = false;
}

/** 아래 창이 닫힐 때 내려간다. 창은 바로 없어지므로 모양만 남긴 그림자를 내려 보낸다(누름·낭독 대상이 아니다). */
export function sinkSheet(dialog: HTMLDialogElement): void {
  if (!dialog.open || !phoneMotion() || !dialog.animate) return;
  const { height } = dialog.getBoundingClientRect();
  if (!height) return;
  const ghost = document.createElement('div');
  ghost.className = dialog.className.replace('overlay-sheet', 'sheet-ghost');
  ghost.innerHTML = dialog.innerHTML;
  ghost.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
  ghost.inert = true;
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, { animation: 'none', height: `${height}px`, pointerEvents: 'none', zIndex: '50' });
  document.body.append(ghost);
  ghost.scrollTop = dialog.scrollTop;
  const done = () => ghost.remove();
  ghost.animate([{ transform: 'translateY(0)' }, { transform: 'translateY(100%)' }], { duration: 220, easing: 'ease-in', fill: 'forwards' }).finished.then(done, done);
}

/** 선택 막대의 고른 표시가 앞 칸에서 새 칸으로 미끄러진다. 움직이는 동안에만 표시 조각을 하나 둔다. */
export function glide(group: HTMLElement, from: HTMLElement, to: HTMLElement): void {
  if (reduced() || !to.animate || !to.offsetWidth) return;
  const look = getComputedStyle(to);
  const mark = document.createElement('span');
  mark.setAttribute('aria-hidden', 'true');
  Object.assign(mark.style, { position: 'absolute', zIndex: '-1', pointerEvents: 'none', transformOrigin: 'left top',
    left: `${to.offsetLeft}px`, top: `${to.offsetTop}px`, width: `${to.offsetWidth}px`, height: `${to.offsetHeight}px`,
    background: look.backgroundColor, borderRadius: look.borderRadius, boxShadow: look.boxShadow });
  Object.assign(group.style, { position: 'relative', isolation: 'isolate' });
  group.querySelectorAll(':scope > span[aria-hidden]').forEach((old) => old.remove());
  group.append(mark);
  const hidden = { backgroundColor: 'transparent', boxShadow: 'none' };
  to.animate([hidden, hidden], { duration: 220 });
  const done = () => mark.remove();
  mark.animate([{ transform: `translate(${from.offsetLeft - to.offsetLeft}px, ${from.offsetTop - to.offsetTop}px) scaleX(${from.offsetWidth / to.offsetWidth})` }, { transform: 'none' }],
    { duration: 220, easing: EASE }).finished.then(done, done);
}
