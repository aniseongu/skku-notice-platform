import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { OPTION_HOVER } from './cls';

export const MENU_TRIGGER = `board-trigger ${OPTION_HOVER} group -mr-[8px] inline-flex min-h-[44px] items-center justify-end gap-[7px] border-0 bg-transparent py-0 pr-[8px] pl-[12px] text-[14px] whitespace-nowrap text-ink-2`;
export const MENU_CHEVRON = 'board-chevron size-[7px] border-r-[1.5px] border-b-[1.5px] border-current [transform:translateY(-2px)_rotate(45deg)] group-aria-expanded:[transform:translateY(2px)_rotate(225deg)]';
export const MENU_OPTIONS = 'board-options absolute top-[calc(100%+4px)] right-0 z-[4] rounded-md border border-line bg-surface p-[4px] [box-shadow:var(--shadow-pop)]';
export const MENU_OPTION = 'board-option flex min-h-[44px] w-full items-center justify-between gap-[12px] rounded-sm border-0 bg-transparent px-[12px] py-0 text-left text-[14px] font-medium whitespace-nowrap text-ink-2 [@media(hover:hover)]:hover:bg-hover active:bg-hover focus-visible:bg-sunken aria-pressed:bg-sunken aria-pressed:font-semibold aria-pressed:text-ink';
export const MENU_CHECK = 'board-check mr-[3px] h-[12px] w-[7px] border-r-[1.5px] border-b-[1.5px] border-current [transform:rotate(45deg)]';

// 위아래·Home·End로 메뉴 항목 사이를 옮긴다.
export function moveFocus(event: KeyboardEvent, selector: string) {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>(selector)];
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === 'ArrowDown' ? (index + 1) % buttons.length
    : event.key === 'ArrowUp' ? (index + buttons.length - 1) % buttons.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : -1;
  if (next >= 0) { event.preventDefault(); buttons[next]?.focus(); }
}

/** 눌러서 펼치는 고르기(휴대폰의 게시판·분류 선택, 동아리 찾기의 분류). `toolbar`는 옵션 줄 왼쪽 끝에 붙고, 폭이 모자라면 이름만 줄여 보인다. */
export function MenuSelect({ label, options, value, onPick, open, setOpen, settled, toolbar = false, wide = false, scroll = false, footer }: {
  label: string;
  options: readonly { id: string; label: string }[];
  value: string;
  onPick: (id: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** 화면이 다시 그려진 뒤에 초점을 옮기기 위한 기다림. */
  settled?: () => Promise<unknown>;
  toolbar?: boolean;
  /** PC에서도 보이고, 긴 목록은 안에서 스크롤한다. */
  wide?: boolean;
  /** 항목이 많은 목록은 화면을 넘지 않게 안에서 스크롤한다. */
  scroll?: boolean;
  footer?: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const current = options.find((option) => option.id === value)?.label ?? options[0].label;
  const focus = (selector: string) => {
    void (settled?.() ?? new Promise((done) => setTimeout(done))).then(() => root.current?.querySelector<HTMLButtonElement>(selector)?.focus());
  };
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return <div ref={root} className={`board-picker relative ${wide ? '' : 'narrow-only min-[720px]:hidden!'} ${toolbar ? 'min-w-[64px] flex-initial' : wide ? 'flex-none' : 'min-w-0 flex-initial'}`} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
  }} onKeyDown={(event) => { if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); focus('.board-trigger'); } }}>
    <button type="button" className={`${MENU_TRIGGER} font-semibold ${toolbar ? 'max-w-full min-w-0 justify-start! -ml-[8px] pl-[8px]!' : wide ? '' : 'max-w-[calc(100%+8px)] min-w-0'}`} aria-label={`${label}: ${current}`} aria-expanded={open}
      aria-controls="board-options" onClick={() => {
        setOpen(!open);
        if (!open) focus('.board-option[aria-pressed="true"]');
      }}>
      {wide ? current : <span className="min-w-0 truncate">{current}</span>}<span className={`${MENU_CHEVRON} ${wide ? '' : 'shrink-0'}`} aria-hidden="true" />
    </button>
    {open ? <div id="board-options" className={`${MENU_OPTIONS} min-w-[max(100%,180px)] ${toolbar ? 'right-auto! left-0!' : ''} w-max max-w-[calc(100vw-2*var(--gutter))] ${wide ? 'max-h-[min(280px,40vh)] overflow-y-auto' : scroll ? 'max-h-[min(420px,50svh)] overflow-y-auto overscroll-contain' : ''}`} role="group" aria-label={`${label} 선택`}
      onKeyDown={(event: KeyboardEvent) => moveFocus(event, '.board-option')}>
      {options.map((option) => <button type="button" className={`board-option ${MENU_OPTION} py-[10px]! whitespace-normal! [overflow-wrap:anywhere]`} key={option.id} aria-pressed={value === option.id}
        onClick={() => { onPick(option.id); setOpen(false); focus('.board-trigger'); }}>
        <span className="min-w-0">{option.label}</span>{value === option.id ? <span className={`${MENU_CHECK} flex-none`} aria-hidden="true" /> : null}</button>)}
      {footer}
    </div> : null}
  </div>;
}
