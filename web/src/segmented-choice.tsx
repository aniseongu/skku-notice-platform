import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { SEGMENTED_GRID, SEGMENTED_INLINE, SEGMENTED_OPTION } from './cls';

export function SegmentedChoice<T extends string | number>({ label, options, value, onPick, disabled, grid, columns = 4, touchHeight, noWrap }: {
  label: string;
  /** 세 번째 값은 글자 앞 아이콘(선택). 휴대폰은 아이콘을 글자 위에 쌓고 PC는 옆에 둔다. */
  options: readonly (readonly [T, string, ReactNode?])[];
  value: T | null;
  onPick: (value: T) => void;
  disabled?: boolean;
  grid?: boolean;
  columns?: 3 | 4;
  touchHeight?: boolean;
  noWrap?: boolean;
}) {
  const [cursor, setCursor] = useState<number | null>(null);
  const focused = cursor ?? Math.max(0, options.findIndex(([option]) => option === value));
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
  const cols = columns === 3 ? 'grid-cols-3' : 'grid-cols-4';
  return <div className={grid ? `${SEGMENTED_GRID} ${cols}` : SEGMENTED_INLINE} role="radiogroup" aria-label={label}
    onKeyDown={move} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setCursor(null); }}>
    {options.map(([option, text, icon], index) => <button type="button" role="radio" key={option}
      className={`${SEGMENTED_OPTION}${touchHeight ? ' min-h-[44px]!' : ''}${noWrap ? ' whitespace-nowrap' : ''}`}
      aria-checked={value === option} tabIndex={index === focused ? 0 : -1} disabled={disabled} onClick={() => onPick(option)}>{icon
        ? <span className="flex flex-col items-center justify-center gap-[2px] min-[720px]:flex-row min-[720px]:gap-[6px]">{icon}<span>{text}</span></span>
        : text}</button>)}
  </div>;
}
