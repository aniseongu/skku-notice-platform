// 휴대폰의 iOS식 움직임. transform·opacity만 쓰고 끝나면 아무 것도 남기지 않는다(목록 자리·스크롤·입력에 영향 없음).
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const EASE = 'cubic-bezier(.32,.72,0,1)';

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
