import { useId, useLayoutEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { sinkSheet } from './motion';
import { isRepeatPress, pressOf, REPEAT_MS, type Press } from './repeat-press';
import { BOTTOM_SHEET, BOTTOM_SHEET_CARD, BOTTOM_SHEET_MOTION, BOTTOM_SHEET_PADDING, HEADER_ICON_BUTTON } from './cls';

const ANCHORED_SHEET = `overlay-sheet ${BOTTOM_SHEET} mt-auto p-0 pb-[env(safe-area-inset-bottom)] min-[720px]:inset-x-auto min-[720px]:top-[var(--overlay-top)] min-[720px]:right-[var(--overlay-right)] min-[720px]:bottom-auto min-[720px]:mt-0 min-[720px]:max-h-[min(70dvh,calc(100dvh-var(--overlay-top)-8px))] min-[720px]:w-[400px] min-[720px]:rounded-lg min-[720px]:pb-0 min-[720px]:animate-none`;
/** 긴 양식: PC에서는 누른 단추 옆에 두되, 높이가 모자라지 않게 위로 올려 붙인다. 휴대폰은 아래 창 그대로다. */
const TALL_WIDTH = 480;
const TALL_SHEET = `overlay-sheet ${BOTTOM_SHEET} mt-auto p-0 pb-[env(safe-area-inset-bottom)] min-[720px]:inset-x-auto min-[720px]:top-[var(--overlay-top)] min-[720px]:right-[var(--overlay-right)] min-[720px]:bottom-auto min-[720px]:mt-0 min-[720px]:max-h-[calc(100dvh-var(--overlay-top)-8px)] min-[720px]:w-[480px] min-[720px]:rounded-lg min-[720px]:pb-0 min-[720px]:animate-none`;
const ENTRY_SHEET = `${BOTTOM_SHEET_CARD} ${BOTTOM_SHEET_PADDING} top-auto min-[720px]:pb-[20px]`;

function isBackdrop(event: MouseEvent<HTMLDialogElement>): boolean {
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
  return event.target === event.currentTarget
    && (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom);
}

/** 창을 닫은 누름을 빠르게 한 번 더 누르면 아래에 있던 줄에 닿는다. 같은 자리의 그 두 번째 누름만 버린다. */
function swallowRepeat(press: Press | null) {
  if (!press) return;
  const left = REPEAT_MS - (performance.now() - press.at);
  if (left <= 0) return;
  const stop = (event: globalThis.MouseEvent) => {
    if (!isRepeatPress(press, event)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener('click', stop, true);
  window.setTimeout(() => window.removeEventListener('click', stop, true), left);
}

// 되돌릴 수 없는 확인창은 PC에서 화면 가운데에 둔다(휴대폰은 다른 창과 같은 아래 시트).
const CENTERED = 'min-[720px]:inset-0! min-[720px]:m-auto! min-[720px]:h-fit';

export function OverlaySheet({ title, trigger, tall = false, centered = false, descriptionId, onClose, children }: {
  title: string;
  trigger?: RefObject<HTMLButtonElement | null>;
  /** 긴 양식(trigger와 함께). */
  tall?: boolean;
  /** PC에서 가운데 작은 창(trigger 없이). */
  centered?: boolean;
  descriptionId?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const headingId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  const lastPress = useRef<Press | null>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    const anchor = trigger?.current;
    if (!dialog || (trigger && !anchor)) return;
    const previousFocus = anchor ?? document.activeElement;
    const root = document.documentElement;
    const locked = root.classList.contains('overflow-hidden');
    root.classList.add('overflow-hidden');
    const position = () => {
      if (!anchor) return;
      const { right, bottom } = anchor.getBoundingClientRect();
      const top = tall ? Math.max(8, Math.min(bottom + 8, window.innerHeight - 728)) : bottom + 8;
      const gap = Math.max(8, root.clientWidth - right);
      dialog.style.setProperty('--overlay-top', `${top}px`);
      // 단추가 화면 왼쪽에 있어도 창이 밖으로 나가지 않는다.
      dialog.style.setProperty('--overlay-right', `${tall ? Math.max(8, Math.min(gap, root.clientWidth - TALL_WIDTH - 8)) : gap}px`);
    };
    if (anchor) {
      position();
      window.addEventListener('resize', position);
    }
    dialog.showModal();
    // 진입 안내는 열자마자 단추에 굵은 포커스 테두리가 생기지 않게 제목에 포커스를 둔다(Tab으로 단추, Escape로 닫기).
    if (!trigger) dialog.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
    return () => {
      if (anchor) window.removeEventListener('resize', position);
      sinkSheet(dialog);
      dialog.close();
      swallowRepeat(lastPress.current);
      if (!locked) root.classList.remove('overflow-hidden');
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [trigger]);

  return <dialog ref={ref} className={`${trigger ? tall ? TALL_SHEET : ANCHORED_SHEET : ENTRY_SHEET} ${centered ? CENTERED : ''} ${BOTTOM_SHEET_MOTION} m-0 w-full max-w-none overscroll-contain text-ink backdrop:bg-[oklch(0.15_0.01_var(--h)/0.4)]`}
    aria-labelledby={headingId} aria-describedby={descriptionId}
    onClose={trigger ? (event) => { if (!event.currentTarget.open) onClose(); } : undefined}
    onCancel={trigger ? (event) => sinkSheet(event.currentTarget) : (event) => { event.preventDefault(); onClose(); }}
    onKeyDown={trigger && !tall ? undefined : (event) => event.stopPropagation()}
    onClickCapture={(event) => { lastPress.current = pressOf(event); }}
    onPointerDown={(event) => { pressedBackdrop.current = isBackdrop(event); }}
    onClick={(event) => {
      if (pressedBackdrop.current && isBackdrop(event)) {
        if (trigger) { sinkSheet(event.currentTarget); event.currentTarget.close(); }
        else onClose();
      }
      pressedBackdrop.current = false;
    }}>
    {trigger ? <header className="sticky top-0 z-[1] flex min-h-[56px] items-center justify-between gap-[8px] border-b border-line bg-surface pr-[8px] pl-[var(--gutter)] min-[720px]:pl-[24px]">
      <h2 id={headingId} className="text-[17px] font-bold">{title}</h2>
      <button type="button" className={`${HEADER_ICON_BUTTON} min-[720px]:size-[44px]!`} aria-label="닫기" onClick={() => { if (ref.current) { sinkSheet(ref.current); ref.current.close(); } }}>
        <svg className="i size-[22px] fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round]" aria-hidden="true"><use href="icons/sprite.svg#close" /></svg>
      </button>
    </header> : <h2 id={headingId} tabIndex={-1} className="text-[18px] leading-[25px] font-bold break-keep text-pretty outline-none">{title}</h2>}
    {children}
  </dialog>;
}
