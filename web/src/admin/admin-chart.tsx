import { BarChart, LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { useEffect, useRef, useState } from 'react';

echarts.use([LineChart, BarChart, GridComponent, TooltipComponent, CanvasRenderer]);

/* 관리자 그래프(Apache ECharts): 한 그래프에 계열 하나, 색은 사이트 강조색 하나, 선 2px, 눈금선은 흐린 선 색.
   그래프는 한 번만 만들고 새 값은 setOption으로 넣어 부드럽게 움직인다. 다크 모드가 바뀌면 색을 다시 읽어 새로 만든다. */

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
/** 막대(한 시간 묶음) 안내 글자: "12월 5일 18시". */
function hourLabel(seconds: number): string {
  const d = new Date((seconds + KST) * 1000);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${d.getUTCHours()}시`;
}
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
  const chart = useRef<echarts.ECharts | null>(null);
  const scheme = useColorScheme();
  const span = x.length > 1 ? x[x.length - 1] - x[0] : 0;
  // 글자 만드는 함수는 매번 바뀌어도 그래프를 새로 만들지 않도록 ref로 읽는다.
  const live = useRef({ x, y, span, format });
  live.current = { x, y, span, format };

  const dataOption = () => {
    const { x: xs, y: ys } = live.current;
    return kind === 'line'
      ? { series: [{ data: xs.map((t, i) => [t * 1000, ys[i]]) }] }
      : { xAxis: { data: xs.map((t) => t * 1000) }, series: [{ data: ys }] };
  };

  // 색과 모양이 바뀔 때만 새로 만든다.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const accent = tokenColor('--accent');
    const ink2 = tokenColor('--text-2');
    const line = tokenColor('--line');
    const surface = tokenColor('--surface');
    const toast = tokenColor('--toast');
    const onToast = tokenColor('--on-toast');
    const fontFamily = getComputedStyle(document.body).fontFamily;
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const label = { color: ink2, fontSize: 12, fontFamily };
    const instance = echarts.init(el, undefined, { renderer: 'canvas', height });
    chart.current = instance;
    const xLabel = (value: number | string) => axisLabel(Number(value) / 1000, live.current.span);
    instance.setOption({
      animation: !still,
      animationDuration: 400,
      animationDurationUpdate: 600,
      animationEasingUpdate: 'cubicOut',
      grid: { left: 44, right: 8, top: 8, bottom: 22 },
      tooltip: {
        trigger: 'axis', confine: true, backgroundColor: toast, borderWidth: 0, padding: [4, 8],
        // 기본값은 툴팁이 0.4초에 걸쳐 따라오고 축 선도 미끄러져 마우스 뒤에서 늦게 뜬다. 0이면 마우스에 바로 붙는다(ECharts 문서 tooltip.transitionDuration).
        transitionDuration: 0, hideDelay: 0,
        textStyle: { color: onToast, fontSize: 12, fontFamily },
        axisPointer: kind === 'line'
          ? { type: 'line', animation: false, lineStyle: { color: ink2, width: 1, type: 'solid' } }
          : { type: 'shadow', animation: false, shadowStyle: { color: line, opacity: 0.5 } },
        formatter: (params: unknown) => {
          // 선 그래프는 값이 [시각, 값]이고, 막대 그래프는 시각이 가로축 칸 이름(axisValue)에 있다.
          const p = (Array.isArray(params) ? params[0] : params) as { value: number | [number, number | null] | null; axisValue?: string | number };
          const [t, v] = Array.isArray(p.value) ? p.value : [Number(p.axisValue), p.value];
          if (v == null || !Number.isFinite(t)) return '';
          return `${kind === 'bars' ? hourLabel(t / 1000) : tipLabel(t / 1000)} · ${live.current.format(v)}`;
        },
      },
      xAxis: kind === 'line'
        ? { type: 'time', min: 'dataMin', max: 'dataMax', axisLine: { lineStyle: { color: line } }, axisTick: { show: false }, splitLine: { show: false },
            axisLabel: { ...label, hideOverlap: true, formatter: xLabel } }
        : { type: 'category', data: [], boundaryGap: true, axisLine: { lineStyle: { color: line } }, axisTick: { show: false }, splitLine: { show: false },
            axisLabel: { ...label, hideOverlap: true, formatter: xLabel } },
      yAxis: {
        type: 'value', min: 0, ...(max != null ? { max, interval: max / 2 } : { splitNumber: 3 }),
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: line, width: 1 } },
        axisLabel: { ...label, formatter: (value: number) => live.current.format(value) },
      },
      series: [kind === 'line'
        ? { type: 'line', smooth: false, showSymbol: false, sampling: 'lttb', connectNulls: false, symbolSize: 8, lineStyle: { color: accent, width: 2 },
            itemStyle: { color: accent, borderColor: surface, borderWidth: 2 },
            emphasis: { focus: 'none', lineStyle: { width: 2, color: accent } }, data: [] }
        : { type: 'bar', barMaxWidth: 24, barCategoryGap: '30%', itemStyle: { color: accent, borderRadius: [4, 4, 0, 0] }, data: [] }],
    });
    instance.setOption(dataOption());
    const resize = new ResizeObserver(() => instance.resize({ width: el.clientWidth, height }));
    resize.observe(el);
    return () => { resize.disconnect(); instance.dispose(); chart.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 값은 아래 효과가 setOption으로 넣는다.
  }, [scheme, kind, max, height]);

  useEffect(() => { chart.current?.setOption(dataOption()); }, [x, y]); // eslint-disable-line react-hooks/exhaustive-deps

  const values = y.filter((v): v is number => v != null);
  const latest = values.at(-1);
  const sum = values.reduce((total, value) => total + value, 0);
  const hours = Math.round(span / 3600) + 1;
  const summary = values.length
    ? `${title}: ${headline === 'sum' ? `${hours}시간 합계 ${format(sum)}` : `지금 ${format(latest!)}`}, 가장 높을 때 ${format(Math.max(...values))}, 가장 낮을 때 ${format(Math.min(...values))}`
    : `${title}: 아직 기록이 없어요`;
  return <figure className="m-0 min-h-[200px] min-w-0 rounded-lg bg-surface px-[16px] pt-[14px] pb-[8px] min-[720px]:border min-[720px]:border-line">
    <figcaption className="flex items-baseline justify-between gap-[8px]">
      <span className="text-[13px] leading-[18px] text-ink-2">{title}</span>
      {headline === 'sum'
        ? <span className="text-[15px] leading-[20px] font-semibold tabular-nums text-ink"><span className="mr-[4px] text-[12px] font-normal text-ink-2">{hours}시간 합계</span>{format(sum)}</span>
        : <span className="text-[15px] leading-[20px] font-semibold tabular-nums text-ink"><span className="mr-[4px] text-[12px] font-normal text-ink-2">지금</span>{latest != null ? format(latest) : '–'}</span>}
    </figcaption>
    <div className="relative mt-[6px]" role="img" aria-label={summary}>
      <div ref={box} className="w-full" style={{ height }} />
      {values.length === 0 ? <p className="absolute inset-0 m-0 grid place-items-center text-[13px] text-ink-2">아직 기록이 없어요</p> : null}
    </div>
  </figure>;
}
