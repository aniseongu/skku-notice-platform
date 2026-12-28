import { useId, useLayoutEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { sinkSheet } from './motion';
import { isRepeatPress, pressOf, REPEAT_MS, type Press } from './repeat-press';
import { BOTTOM_SHEET, BOTTOM_SHEET_CARD, BOTTOM_SHEET_MOTION, BOTTOM_SHEET_PADDING, HEADER_ICON_BUTTON } from './cls';

const ANCHORED_SHEET = `overlay-sheet ${BOTTOM_SHEET} mt-auto p-0 pb-[env(safe-area-inset-bottom)] min-[720px]:inset-x-auto min-[720px]:top-[var(--overlay-top)] min-[720px]:right-[var(--overlay-right)] min-[720px]:bottom-auto min-[720px]:mt-0 min-[720px]:max-h-[min(70dvh,calc(100dvh-var(--overlay-top)-8px))] min-[720px]:w-[400px] min-[720px]:rounded-lg min-[720px]:pb-0 min-[720px]:animate-none`;
/** 긴 양식(모집 글): 휴대폰은 전체 화면, PC는 누른 자리와 상관없는 가운데 큰 창. 키보드가 올라오면 보이는 높이(--sheet-h)에 맞춘다. */
const FULL_SHEET = `overlay-sheet fixed inset-0 h-[100dvh] max-h-none flex-col overflow-y-auto border-0 bg-surface p-0 scroll-pt-[72px] scroll-pb-[96px] open:flex max-[719px]:top-[var(--sheet-top,0px)] max-[719px]:bottom-auto max-[719px]:h-[var(--sheet-h,100dvh)] min-[720px]:m-auto! min-[720px]:h-[calc(100dvh-48px)] min-[720px]:w-[560px] min-[720px]:rounded-lg min-[720px]:border min-[720px]:border-line min-[720px]:shadow-lg min-[720px]:animate-none`;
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

export function OverlaySheet({ title, trigger, full = false, centered = false, descriptionId, onClose, children }: {
  title: string;
  trigger?: RefObject<HTMLButtonElement | null>;
  /** 긴 양식(trigger 없이). 머리 줄에 제목과 닫기를 두고, 닫으려 하면 onClose만 부른다(닫을지는 부른 쪽이 정한다). */
  full?: boolean;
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
      dialog.style.setProperty('--overlay-top', `${bottom + 8}px`);
      dialog.style.setProperty('--overlay-right', `${Math.max(8, root.clientWidth - right)}px`);
    };
    if (anchor) {
      position();
      window.addEventListener('resize', position);
    }
    // 화면 키보드는 레이아웃 높이를 줄이지 않는 브라우저가 많다. 보이는 영역에 맞춰야 아래 단추가 키보드 뒤로 숨지 않는다.
    const viewport = full ? window.visualViewport : null;
    const fit = () => {
      dialog.style.setProperty('--sheet-h', `${viewport!.height}px`);
      dialog.style.setProperty('--sheet-top', `${viewport!.offsetTop}px`);
      const field = document.activeElement;
      if (field instanceof HTMLElement && dialog.contains(field) && field.matches('input, textarea')) field.scrollIntoView({ block: 'nearest' });
    };
    if (viewport) {
      fit();
      viewport.addEventListener('resize', fit);
      viewport.addEventListener('scroll', fit);
    }
    dialog.showModal();
    // 진입 안내는 열자마자 단추에 굵은 포커스 테두리가 생기지 않게 제목에 포커스를 둔다(Tab으로 단추, Escape로 닫기).
    if (!trigger) dialog.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
    return () => {
      if (anchor) window.removeEventListener('resize', position);
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
      sinkSheet(dialog);
      dialog.close();
      swallowRepeat(lastPress.current);
      if (!locked) root.classList.remove('overflow-hidden');
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [trigger, full]);

  const header = !!trigger || full;
  return <dialog ref={ref} className={`${full ? FULL_SHEET : trigger ? ANCHORED_SHEET : ENTRY_SHEET} ${centered ? CENTERED : ''} ${BOTTOM_SHEET_MOTION} ${full ? '' : 'm-0'} w-full max-w-none overscroll-contain text-ink backdrop:bg-[oklch(0.15_0.01_var(--h)/0.4)]`}
    aria-labelledby={headingId} aria-describedby={descriptionId}
    // 전체 창은 우리가 닫는다. 브라우저가 두 번째 Esc·안드로이드 뒤로 가기로 스스로 닫으면 다시 열고 묻는다.
    onClose={full ? (event) => { const node = event.currentTarget; if (!node.open && node.isConnected) { node.showModal(); onClose(); } } : trigger ? (event) => { if (!event.currentTarget.open) onClose(); } : undefined}
    onCancel={(event) => {
      // 파일 선택을 취소할 때도 input에서 cancel이 올라온다. 창 자체의 취소만 처리한다.
      if (event.target !== event.currentTarget) return;
      if (trigger) sinkSheet(event.currentTarget);
      else { event.preventDefault(); onClose(); }
    }}
    onKeyDown={trigger ? undefined : (event) => { event.stopPropagation(); if (full && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose(); } }}
    onClickCapture={(event) => { lastPress.current = pressOf(event); }}
    onPointerDown={(event) => { pressedBackdrop.current = isBackdrop(event); }}
    onClick={(event) => {
      if (pressedBackdrop.current && isBackdrop(event)) {
        if (trigger) { sinkSheet(event.currentTarget); event.currentTarget.close(); }
        else onClose();
      }
      pressedBackdrop.current = false;
    }}>
    {header ? <header className={`sticky top-0 z-[2] flex min-h-[56px] flex-none items-center justify-between gap-[8px] border-b border-line bg-surface pr-[8px] pl-[var(--gutter)] min-[720px]:pl-[24px] ${full ? 'max-[719px]:min-h-[calc(56px+env(safe-area-inset-top))] max-[719px]:pt-[env(safe-area-inset-top)]' : ''}`}>
      <h2 id={headingId} tabIndex={full ? -1 : undefined} className={`text-[17px] font-bold ${full ? 'outline-none' : ''}`}>{title}</h2>
      <button type="button" className={`${HEADER_ICON_BUTTON} min-[720px]:size-[44px]!`} aria-label="닫기" onClick={() => { if (full) onClose(); else if (ref.current) { sinkSheet(ref.current); ref.current.close(); } }}>
        <svg className="i size-[22px] fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round]" aria-hidden="true"><use href="icons/sprite.svg#close" /></svg>
      </button>
    </header> : <h2 id={headingId} tabIndex={-1} className="text-[18px] leading-[25px] font-bold break-keep text-pretty outline-none">{title}</h2>}
    {children}
  </dialog>;
}
