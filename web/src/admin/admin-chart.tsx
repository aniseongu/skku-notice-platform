import { useEffect, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';

/* 관리자 그래프: 한 그래프에 계열 하나(축 하나), 색은 사이트 강조색 하나, 선 2px, 눈금선은 흐린 선 색.
   마우스·손가락을 올리면 세로선과 그 시각의 값이 보인다. 다크 모드가 바뀌면 색을 다시 읽어 그린다. */

export interface ChartProps {
  title: string;
  /** 초 단위 시각 */
  x: number[];
  y: (number | null)[];
  kind: 'line' | 'bars';
  format: (value: number) => string;
  /** 고정 최대값(퍼센트 그래프는 100) */
  max?: number;
  height?: number;
  /** 제목 옆 큰 숫자: 마지막 값(기본) 또는 기간 합계 */
  headline?: 'latest' | 'sum';
}

/** 토큰(light-dark() 포함)을 브라우저가 계산한 실제 색으로 바꾼다. 캔버스는 var()를 모른다. */
function tokenColor(name: string): string {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  probe.style.display = 'none';
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

const KST = 9 * 3600;
const two = (n: number) => String(n).padStart(2, '0');
/** 축 글자: 짧은 기간은 "17:30", 하루 안팎은 "17시", 여러 날은 "5일 17시"(한국 시간). */
function axisLabel(seconds: number, span: number): string {
  const d = new Date((seconds + KST) * 1000);
  if (span > 30 * 3600) return `${d.getUTCDate()}일 ${d.getUTCHours()}시`;
  if (span > 8 * 3600) return `${d.getUTCHours()}시`;
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}
/** 값 안내 글자: 날짜와 분까지. */
function tipLabel(seconds: number): string {
  const d = new Date((seconds + KST) * 1000);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

function useColorScheme(): string {
  const [scheme, setScheme] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const change = () => setScheme(media.matches ? 'dark' : 'light');
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return scheme;
}

export function Chart({ title, x, y, kind, format, max, height = 150, headline = 'latest' }: ChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  const scheme = useColorScheme();
  const span = x.length > 1 ? x[x.length - 1] - x[0] : 0;

  // 색과 모양이 바뀔 때만 새로 만들고, 값만 바뀌면 setData로 움직인다.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const accent = tokenColor('--accent');
    const ink2 = tokenColor('--text-2');
    const line = tokenColor('--line');
    const font = `12px ${getComputedStyle(document.body).fontFamily}`;
    const axis: uPlot.Axis = { stroke: ink2, font, grid: { stroke: line, width: 1 }, ticks: { show: false }, size: 36 };
    const bars = kind === 'bars' ? uPlot.paths.bars?.({ size: [0.7, 24], radius: 0.25, align: 0 }) : undefined;
    const opts: uPlot.Options = {
      width: el.clientWidth || 300,
      height,
      legend: { show: false },
      cursor: { drag: { x: false, y: false }, points: { size: 8, fill: accent, stroke: tokenColor('--surface'), width: 2 } },
      scales: { x: { time: true }, y: { range: (_u, _min, dataMax) => [0, max ?? Math.max(1, dataMax * 1.15)] } },
      axes: [
        { ...axis, grid: { show: false }, space: 64, values: (_u, splits) => splits.map((s) => axisLabel(s, span)) },
        { ...axis, values: (_u, splits) => splits.map((s) => format(s)), size: 48 },
      ],
      series: [{}, {
        stroke: accent, width: 2, fill: kind === 'bars' ? accent : undefined, paths: bars,
        points: { show: false }, spanGaps: false,
      }],
      hooks: {
        setCursor: [(u) => {
          const t = tip.current;
          if (!t) return;
          const i = u.cursor.idx;
          const value = i == null ? null : u.data[1][i];
          if (i == null || value == null) { t.hidden = true; return; }
          t.hidden = false;
          t.textContent = `${tipLabel(u.data[0][i])} · ${format(value)}`;
          const left = Math.min(Math.max((u.cursor.left ?? 0) + u.over.offsetLeft - t.offsetWidth / 2, 0), el.clientWidth - t.offsetWidth);
          t.style.left = `${left}px`;
        }],
      },
    };
    plot.current = new uPlot(opts, [x, y] as uPlot.AlignedData, el);
    const resize = new ResizeObserver(() => plot.current?.setSize({ width: el.clientWidth, height }));
    resize.observe(el);
    return () => { resize.disconnect(); plot.current?.destroy(); plot.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 값은 아래 효과가 setData로 넣는다.
  }, [scheme, kind, max, height, span > 30 * 3600, span > 8 * 3600]);

  useEffect(() => { plot.current?.setData([x, y] as uPlot.AlignedData); }, [x, y]);

  const values = y.filter((v): v is number => v != null);
  const latest = values.at(-1);
  const sum = values.reduce((total, value) => total + value, 0);
  const hours = Math.round(span / 3600) + 1;
  const summary = values.length
    ? `${title}: ${headline === 'sum' ? `${hours}시간 합계 ${format(sum)}` : `지금 ${format(latest!)}`}, 가장 높을 때 ${format(Math.max(...values))}, 가장 낮을 때 ${format(Math.min(...values))}`
    : `${title}: 아직 기록이 없어요`;
  return <figure className="m-0 min-w-0 rounded-lg bg-surface px-[16px] pt-[14px] pb-[8px] min-[720px]:border min-[720px]:border-line">
    <figcaption className="flex items-baseline justify-between gap-[8px]">
      <span className="text-[13px] leading-[18px] text-ink-2">{title}</span>
      {headline === 'sum'
        ? <span className="text-[15px] leading-[20px] font-semibold tabular-nums text-ink"><span className="mr-[4px] text-[12px] font-normal text-ink-2">{hours}시간 합계</span>{format(sum)}</span>
        : <span className="text-[15px] leading-[20px] font-semibold tabular-nums text-ink"><span className="mr-[4px] text-[12px] font-normal text-ink-2">지금</span>{latest != null ? format(latest) : '–'}</span>}
    </figcaption>
    <div className="relative mt-[6px]" role="img" aria-label={summary}>
      <div ref={box} className="w-full" />
      <div ref={tip} hidden className="pointer-events-none absolute top-0 z-[1] whitespace-nowrap rounded-sm bg-toast px-[8px] py-[4px] text-[12px] leading-[16px] text-on-toast tabular-nums" />
      {values.length === 0 ? <p className="absolute inset-0 m-0 grid place-items-center text-[13px] text-ink-2">아직 기록이 없어요</p> : null}
    </div>
  </figure>;
}
