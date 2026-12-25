import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { glide } from './motion';
import { SEGMENTED_GRID, SEGMENTED_INLINE, SEGMENTED_OPTION } from './cls';

export function SegmentedChoice<T extends string | number>({ label, options, value, onPick, disabled, grid, columns = 4, wideColumns, touchHeight, noWrap, className = '' }: {
  label: string;
  /** 세 번째 값은 글자 앞 아이콘(선택). 휴대폰은 아이콘을 글자 위에 쌓고 PC는 옆에 둔다.
   *  네 번째 값은 글자 뒤 덧붙임(선택, 아이콘이 있을 때만): label은 낭독용 글자로 단추 이름이 "글자, label"이 되고,
   *  node는 화면에만 보이는 표시로, node 자신에 aria-hidden을 단다. 위치는 node 쪽에서 절대 위치로 정한다(감싸는 칸이 내용 크기의 relative inline-flex).
   *  숨긴 글자로 이으면 Chrome이 "글자 , 덧붙임"처럼 공백을 넣어서 aria-label로 정한다. 관리자 탭의 대기 건수 배지가 쓴다. */
  options: readonly (readonly [T, string, ReactNode?, { label: string; node: ReactNode }?])[];
  value: T | null;
  onPick: (value: T) => void;
  disabled?: boolean;
  grid?: boolean;
  columns?: 2 | 3 | 4 | 5;
  /** 720px부터의 칸 수(휴대폰에서 글자가 긴 선택지를 두 줄로 둘 때). */
  wideColumns?: 4;
  touchHeight?: boolean;
  noWrap?: boolean;
  className?: string;
}) {
  const [cursor, setCursor] = useState<number | null>(null);
  const focused = cursor ?? Math.max(0, options.findIndex(([option]) => option === value));
  const group = useRef<HTMLDivElement>(null);
  const shown = useRef(value);
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = value;
    if (before === value || !group.current) return;
    const radios = group.current.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    const at = (option: T | null) => radios[options.findIndex(([id]) => id === option)];
    const from = at(before), to = at(value);
    if (from && to) glide(group.current, from, to);
  }, [value]);   // eslint-disable-line react-hooks/exhaustive-deps
  const verticalStep = grid && options.length > columns ? columns : 1;
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const index = radios.indexOf(event.target as HTMLButtonElement);
    if (index < 0 || disabled) return;
    const next = {
      ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - verticalStep, ArrowDown: index + verticalStep,
      Home: 0, End: radios.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const clamped = Math.max(0, Math.min(next, radios.length - 1));
    setCursor(clamped);
    radios[clamped]?.focus();
  };
  const cols = `${columns === 2 ? 'grid-cols-2' : columns === 3 ? 'grid-cols-3' : columns === 5 ? 'grid-cols-5' : 'grid-cols-4'}${wideColumns === 4 ? ' min-[720px]:grid-cols-4' : ''}`;
  return <div ref={group} className={`${grid ? `${SEGMENTED_GRID} ${cols}` : SEGMENTED_INLINE} ${className}`} role="radiogroup" aria-label={label}
    onKeyDown={move} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setCursor(null); }}>
    {options.map(([option, text, icon, after], index) => <button type="button" role="radio" key={option}
      className={`${SEGMENTED_OPTION}${touchHeight ? ' min-h-[44px]!' : ''}${noWrap ? ' whitespace-nowrap' : ''}`}
      aria-checked={value === option} aria-label={after ? `${text}, ${after.label}` : undefined} tabIndex={index === focused ? 0 : -1} disabled={disabled} onClick={() => onPick(option)}>{icon
        ? <span className={`${after ? 'relative inline-flex align-middle' : 'flex'} flex-col items-center justify-center gap-[2px] min-[720px]:flex-row min-[720px]:gap-[6px]`}>{icon}<span>{text}</span>{after?.node}</span>
        : text}</button>)}
  </div>;
}
