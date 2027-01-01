// 로그인 화면의 제품 예시. 화면 속 그림은 우리 앱을 지어낸 공지로 직접 찍은 것이다(scripts/capture-showcase.mjs).
// 기기 틀 참고(MIT): Magic UI iphone.tsx(https://github.com/magicuidesign/magicui)의 이어지는 둥근 모서리와 금속 테두리,
// devices.css(https://github.com/picturepan2/devices.css)의 MacBook 뚜껑·하판 비율. 애플 로고·제품 이름·글꼴·배경화면은 쓰지 않는다.
// 금속 색과 명암(그라데이션)은 토큰에 없어 아래 상수로 모았고 기기 틀 안에서만 쓴다(사용자 요청에 따른 예외).
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { APP_NAME } from './brand';

const METAL = {
  rim: ['#d9d6cf', '#8f8b83', '#f1eee8', '#aaa69e', '#918d85', '#b0aca4', '#e8e5de', '#807c75', '#bcb8b0'],
  rimStops: [0, 0.02, 0.055, 0.15, 0.5, 0.88, 0.95, 0.985, 1],
  edge: '#77736c', key: '#a5a199', keyEdge: '#6d6a64', glass: '#050506', lens: '#121a2e',
  lid: '#0c0c0e', lidEdge: '#85888d',
  lights: ['#ff5f57', '#febc2e', '#28c840'],
};

const SCENE_MS = [4000, 5600, 4500];
/** 장면 안의 손동작 시각. 목록: 주인공 줄 누름. 상세: 저장 단추 누름, 저장됨(PC에서만 보인다. 휴대폰은 저장 단추가 보이는 칸 아래에 있다). */
const BEATS = [[3400], [3400, 3800], []];
// 그림 속 주인공 줄과 저장 단추의 자리(그림 크기에 대한 %). 다시 찍으면 capture-showcase.mjs가 출력하는 ROW·SAVE 값으로 맞춘다.
type Rect = { left: string; top: string; width: string; height: string };
const PHONE_ROW = { left: '0.00%', top: '35.47%', width: '100.00%', height: '13.27%' };
/** 상세의 판단 이유 줄. 맞춤 확인 장면에서 눈이 갈 곳을 옅게 짚는다. */
const PHONE_REASON = { left: '3.04%', top: '19.67%', width: '93.91%', height: '3.53%' };
/** 알림이 오는 날(마감 3일 전)의 마감 줄. 알림과 뒤 화면의 남은 날이 어긋나지 않게 덮는다. */
const PC_ROW = { left: '21.02%', top: '22.51%', width: '78.98%', height: '10.93%' };
const PC_REASON = { left: '68.21%', top: '23.77%', width: '29.67%', height: '4.08%' };
const PC_SAVE = { left: '79.13%', top: '2.17%', width: '3.05%', height: '5.79%' };
const PHONE_DDAY = { left: '4.44%', top: '23.74%', width: '91.11%', height: '2.93%' };

const SCENES: { name: string; lines: [string, string] }[] = [
  { name: '모아보기', lines: ['학과·장학·동아리', '공지를 한곳에서 봐요'] },
  { name: '맞춤 확인', lines: ['내 학과·학년에 맞는지', 'AI가 이유와 함께 알려 줘요'] },
  { name: '마감 알림', lines: ['저장한 공지는 마감\u00a0전에', '알림으로 알려 줘요'] },
];
const TITLE = '겨울방학 소프트웨어 인턴 모집 안내';

type Theme = 'auto' | 'light' | 'dark';
const shot = (name: string, scheme: 'light' | 'dark') => `showcase/${name}-${scheme}.webp?v=16`;

/** 앱에서 고른 테마를 따른다. 자동이면 브라우저가 기기 설정에 맞는 한 장만 받는다. */
function Shot({ name, theme, width, height }: { name: string; theme: Theme; width: number; height: number }) {
  const image = <img src={shot(name, theme === 'dark' ? 'dark' : 'light')} alt="" width={width} height={height} decoding="async" fetchPriority="low" draggable={false} className="block size-full" />;
  return theme === 'auto' ? <picture><source media="(prefers-color-scheme: dark)" srcSet={shot(name, 'dark')} />{image}</picture> : image;
}

/** 저장한 공지의 마감 알림. 왼쪽 설치 아이콘, 문구는 실제 푸시(push_collection.py compose_message의 days_before)와 같다. 3일 전과 하루 전, 오전에 간다. */
function Push({ on, className }: { on: boolean; className: string }) {
  return <div className={`showcase-push absolute flex items-start gap-[0.7em] rounded-[1.2em] border border-line bg-surface px-[0.8em] py-[0.7em] leading-[1.4] [box-shadow:var(--shadow-pop)] [transition:translate_250ms_cubic-bezier(0.32,0.72,0,1),opacity_250ms_ease-out] motion-reduce:[transition:none] ${on ? 'translate-y-0 opacity-100 delay-300' : '-translate-y-[130%] opacity-0'} ${className}`}>
    <img src="icon-192.png" alt="" width="192" height="192" className="size-[2.9em] flex-none rounded-[0.65em] border border-line" />
    <div className="min-w-0 flex-1">
      <p className="m-0 flex items-start gap-[0.5em] font-bold text-ink break-keep"><span className="min-w-0 flex-1">{TITLE}</span><span className="flex-none text-[0.85em] font-normal text-ink-2">지금</span></p>
      <p className="m-0 text-ink break-keep">마감까지 3일 남았어요</p>
      <p className="m-0 text-ink-2 break-keep">소프트웨어학과 공지</p>
    </div>
  </div>;
}

const Reason = ({ on, at }: { on: boolean; at: Rect }) =>
  <span className={`showcase-reason absolute rounded-sm bg-accent [transition:opacity_250ms_ease-out] motion-reduce:[transition:none] ${on ? 'opacity-15 delay-300' : 'opacity-0'}`} style={at} />;

const Press = ({ on, at, className = 'showcase-pick' }: { on: boolean; at: Rect; className?: string }) =>
  <span className={`${className} absolute bg-ink [transition:opacity_150ms_ease-out] motion-reduce:[transition:none] ${on ? 'opacity-10' : 'opacity-0'}`} style={at} />;

/** 상세의 저장(책갈피) 단추: 눌림 표시 뒤 저장된 모양의 조각 그림이 덮인다. */
function Save({ name, theme, at, beat, saved }: { name: string; theme: Theme; at: Rect; beat: number; saved: boolean }) {
  return <>
    <span className={`showcase-saved absolute [transition:opacity_150ms_ease-out] motion-reduce:[transition:none] ${saved ? 'opacity-100' : 'opacity-0'}`} style={at}><Shot name={name} theme={theme} width={88} height={88} /></span>
    <Press on={beat === 1} at={at} className="showcase-save-press rounded-[20%]" />
  </>;
}

const Dday = ({ name, theme, at, on }: { name: string; theme: Theme; at: Rect; on: boolean }) =>
  <span className={`showcase-dday absolute [transition:opacity_150ms_ease-out] motion-reduce:[transition:none] ${on ? 'opacity-100' : 'opacity-0'}`} style={at}><Shot name={name} theme={theme} width={603} height={36} /></span>;

/** 지금 장면이 얼마나 지났는지 차오르는 선. 누르는 것이 아니다. 멈추면 그 자리에 선다. */
const Bar = ({ on, ms, running, className = '' }: { on: boolean; ms?: number; running: boolean; className?: string }) =>
  <span aria-hidden="true" className={`showcase-bar block h-[3px] overflow-hidden rounded-pill bg-line ${className}`}>
    {on ? <span className={`block size-full origin-left rounded-pill bg-accent ${ms ? '[animation:showcase-fill_linear_both]' : ''}`} style={ms ? { animationDuration: `${ms}ms`, animationPlayState: running ? 'running' : 'paused' } : undefined} /> : null}
  </span>;

/** 이어지는 곡률(continuous corner)의 둥근 사각형. Magic UI iphone.tsx의 식이다. */
function roundedRect(x: number, y: number, width: number, height: number, radius: number) {
  const right = x + width, bottom = y + height;
  const [a, b, c, d, e, f, g, h] = [1.5287, 1.0885, 0.8684, 0.6315, 0.3728, 0.1691, 0.0749, 0].map((ratio) => ratio * radius);
  return [
    `M${x + a} ${y}H${right - a}`,
    `C${right - b} ${y} ${right - c} ${y + h} ${right - d} ${y + g}`,
    `C${right - e} ${y + f} ${right - f} ${y + e} ${right - g} ${y + d}`,
    `C${right} ${y + c} ${right} ${y + b} ${right} ${y + a}V${bottom - a}`,
    `C${right} ${bottom - b} ${right} ${bottom - c} ${right - g} ${bottom - d}`,
    `C${right - f} ${bottom - e} ${right - e} ${bottom - f} ${right - d} ${bottom - g}`,
    `C${right - c} ${bottom} ${right - b} ${bottom} ${right - a} ${bottom}H${x + a}`,
    `C${x + b} ${bottom} ${x + c} ${bottom} ${x + d} ${bottom - g}`,
    `C${x + e} ${bottom - f} ${x + f} ${bottom - e} ${x + g} ${bottom - d}`,
    `C${x} ${bottom - c} ${x} ${bottom - b} ${x} ${bottom - a}V${y + a}`,
    `C${x} ${y + b} ${x} ${y + c} ${x + g} ${y + d}`,
    `C${x + f} ${y + e} ${x + e} ${y + f} ${x + d} ${y + g}`,
    `C${x + c} ${y} ${x + b} ${y} ${x + a} ${y}Z`,
  ].join('');
}
const SCREEN_PATH = roundedRect(17, 15, 402, 874, 62);
const RIM_PATH = roundedRect(2.5, 1.5, 431, 901, 76) + roundedRect(11, 10, 414, 884, 67.5);
const BEZEL_PATH = roundedRect(7, 6, 422, 892, 71.5);

/** 휴대폰 화면(402×874): 상태 표시줄 54, 앱 800, 홈 막대 20. */
type Story = { scene: number; beat: number; theme: Theme };

function Phone({ scene, beat, theme, className, pushText = 'text-[length:max(9px,3.6cqw)]' }: Story & { className: string; pushText?: string }) {
  const id = useId();
  const detail = scene > 0;
  // 상세는 옆에서 밀려 들어오고, 처음으로 돌아갈 때는 옅어지기만 한다(자리는 그 뒤에 옮긴다).
  const layer = `absolute inset-0 motion-reduce:[transition:none] ${detail ? '[transition:translate_250ms_cubic-bezier(0.32,0.72,0,1),opacity_250ms_ease-out]' : '[transition:opacity_250ms_ease-out,translate_0s_250ms]'}`;
  const app = 'absolute inset-x-0 top-[6.18%] h-[91.53%]';
  return <div className={`showcase-phone aspect-[436/904] ${className}`}>
    <div className="absolute top-[1.66%] left-[3.9%] h-[96.68%] w-[92.2%] overflow-hidden rounded-[15.4%/7.1%] bg-surface [container-type:inline-size]">
      <div className={`absolute inset-0 bg-bg motion-reduce:[transition:none] ${detail ? '-translate-x-1/4 [transition:translate_250ms_cubic-bezier(0.32,0.72,0,1)]' : 'translate-x-0'}`}>
        <div className="absolute inset-x-0 bottom-0 h-[8%] bg-surface" />
        <div className={app}><Shot name="phone-list" theme={theme} width={603} height={1200} /><Press on={scene === 0 && beat === 1} at={PHONE_ROW} /></div>
      </div>
      <div className={`${layer} bg-surface ${detail ? 'translate-x-0 opacity-100' : 'translate-x-full opacity-0'}`}>
        <div className={app}>
          <Shot name="phone-detail" theme={theme} width={603} height={1200} />
          <Dday name="phone-dday" theme={theme} at={PHONE_DDAY} on={scene === 2} />
          <Reason on={scene === 1} at={PHONE_REASON} />
        </div>
      </div>
      <svg className="absolute top-0 left-0 block w-full text-ink" viewBox="0 0 402 54" fill="currentColor">
        <text x="70" y="36" textAnchor="middle" fontSize="17" fontWeight="600">9:41</text>
        <path d="M296 32h3v4h-3zM301 29h3v7h-3zM306 26h3v10h-3zM311 23h3v13h-3z" />
        <path d="M320 27.5q9-8 18 0l-2.4 2.6q-6.6-5.8-13.2 0zM324.2 32q4.800-4 9.600 0l-4.8 5z" />
        <rect x="346" y="23.500" width="24" height="12.500" rx="3.500" fill="none" stroke="currentColor" strokeOpacity=".4" />
        <rect x="348" y="25.500" width="20" height="8.500" rx="2" />
        <path d="M371.500 27.500v4.500q2-.6 2-2.25t-2-2.25z" opacity=".4" />
      </svg>
      <span className="absolute bottom-[0.8%] left-1/2 h-[0.6%] w-[35%] -translate-x-1/2 rounded-pill bg-ink" />
      <Push on={scene === 2} className={`inset-x-[2.5%] top-[7.9%] ${pushText}`} />
    </div>
    <svg className="absolute inset-0 block size-full" viewBox="0 0 436 904" fill="none">
      <defs>
        <linearGradient id={id} x2="0" y2="1">{METAL.rim.map((color, i) => <stop key={METAL.rimStops[i]} offset={METAL.rimStops[i]} stopColor={color} />)}</linearGradient>
      </defs>
      <g fill={METAL.key} stroke={METAL.keyEdge} strokeWidth=".6">
        <rect x=".5" y="164" width="5" height="33" rx="1.5" />
        <rect x=".5" y="231" width="5" height="64" rx="1.5" />
        <rect x=".5" y="312" width="5" height="64" rx="1.5" />
        <rect x="430.5" y="262" width="5" height="104" rx="1.5" />
      </g>
      <path d={RIM_PATH} fill={`url(#${id})`} fillRule="evenodd" stroke={METAL.edge} strokeWidth=".8" />
      <path d={BEZEL_PATH + SCREEN_PATH} fill={METAL.glass} fillRule="evenodd" />
      <rect x="155" y="29" width="126" height="37" rx="18.5" fill="#000" />
      <circle cx="262" cy="47.5" r="6" fill={METAL.lens} />
    </svg>
  </div>;
}

/** 노트북의 화면 부분만(받침대는 그리지 않는다, 사용자 요청). 1180×658: 브라우저 막대 36, 앱 622. */
function Laptop({ scene, beat, theme, className }: Story & { className: string }) {
  return <div className={`showcase-laptop [container-type:inline-size] ${className}`}>
    <div className="rounded-[2cqw] border p-[0.9cqw]" style={{ background: METAL.lid, borderColor: METAL.lidEdge }}>
      <div className="relative aspect-[1180/658] overflow-hidden rounded-[1.1cqw] bg-surface [container-type:inline-size]">
        <div className="absolute inset-x-0 top-0 flex h-[5.47%] items-center border-b border-line bg-sunken">
          <span className="flex gap-[0.6cqw] pl-[1.2cqw]">{METAL.lights.map((color) => <span key={color} className="size-[0.95cqw] rounded-pill" style={{ background: color }} />)}</span>
          <span className="absolute left-1/2 w-[30%] -translate-x-1/2 rounded-[0.6cqw] bg-surface text-center text-[length:1.3cqw] leading-[1.8] text-ink-2">skku-notice-platform.pages.dev</span>
        </div>
        <div className="absolute inset-x-0 bottom-0 h-[94.53%] overflow-clip">
          {/* PC 화면은 글자가 작아서, 맞춤 확인 장면에서는 상세 쪽으로 다가간다. 배율은 왼쪽 메뉴만 빠지고 목록과 상세는 온전히 남는 값이다. */}
          <div className={`showcase-camera absolute inset-0 origin-top-right [transition:scale_600ms_cubic-bezier(0.32,0.72,0,1)] motion-reduce:[transition:none] ${scene === 1 ? 'scale-[1.266] delay-[400ms]' : 'scale-100'}`}>
          <Shot name="pc-list" theme={theme} width={1600} height={843} />
          <Press on={scene === 0 && beat === 1} at={PC_ROW} />
          <div className={`absolute inset-0 [transition:opacity_200ms_ease-out] motion-reduce:[transition:none] ${scene > 0 ? 'opacity-100' : 'opacity-0'}`}>
            <Shot name="pc-detail" theme={theme} width={1600} height={843} />
            <Save name="pc-save" theme={theme} at={PC_SAVE} beat={scene === 1 ? beat : 0} saved={scene === 2 || (scene === 1 && beat === 2)} />
            <div className={`showcase-later absolute inset-0 [transition:opacity_200ms_ease-out] motion-reduce:[transition:none] ${scene === 2 ? 'opacity-100' : 'opacity-0'}`}><Shot name="pc-later" theme={theme} width={1600} height={843} /></div>
            <Reason on={scene === 1} at={PC_REASON} />
          </div>
          </div>
          <Push on={scene === 2} className="top-[1.5%] right-[1%] w-[42%] text-[length:1.9cqw]" />
        </div>
      </div>
    </div>
  </div>;
}

/** 버튼 없이 공지 하나의 이야기(목록 → 상세에서 저장 → 마감 알림)를 되풀이한다. 기기를 누르면 멈추고 다시 누르면 간다.
 * 마우스를 올린 동안은 잠시 선다. 키보드에는 초점이 왔을 때만 보이는 단추를 둔다. */
export function LoginShowcase({ wide, theme, className = '' }: { wide: boolean; theme: Theme; className?: string }) {
  const stage = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [picked, setScene] = useState(0);
  const [done, setDone] = useState({ scene: 0, beat: 0 });
  const [playing, setPlaying] = useState(true);
  const [hovered, setHovered] = useState(false);
  const [inView, setInView] = useState(false);
  const [pageShown, setPageShown] = useState(() => !document.hidden);
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const onReduced = () => setReduced(query.matches);
    const onVisibility = () => setPageShown(!document.hidden);
    const observer = new IntersectionObserver((entries) => setInView(entries[entries.length - 1].intersectionRatio >= 0.2), { threshold: [0, 0.2] });
    if (stage.current) observer.observe(stage.current);
    query.addEventListener('change', onReduced);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer.disconnect();
      query.removeEventListener('change', onReduced);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  // 움직임을 줄이면 상세 장면에 서 있는다.
  const scene = reduced ? 1 : picked;
  const running = !reduced && playing && !hovered && inView && pageShown;
  // 멈췄다 다시 가면 남은 시간부터 잇는다. 처음부터 다시 세면 저장된 책갈피가 풀렸다가 또 눌린다.
  const elapsed = useRef(0);
  useEffect(() => {
    if (!running) return;
    const from = elapsed.current, started = performance.now();
    let moved = false;
    const next = window.setTimeout(() => { moved = true; elapsed.current = 0; setDone({ scene: picked, beat: 0 }); setScene((picked + 1) % SCENES.length); }, SCENE_MS[picked] - from);
    const beats = BEATS[picked].map((at, i) => at > from ? window.setTimeout(() => setDone({ scene: picked, beat: i + 1 }), at - from) : 0);
    return () => {
      if (!moved) elapsed.current = Math.min(SCENE_MS[picked], from + performance.now() - started);
      [next, ...beats].forEach((timer) => window.clearTimeout(timer));
    };
  }, [running, picked]);
  // 움직임을 줄였을 때의 정지 장면은 저장하기 전의 상세다.
  const beat = !reduced && done.scene === scene ? done.beat : 0;
  const toggle = () => { setHovered(false); setPlaying(!playing); };
  // 휴대폰에서는 휴대폰(아래 끝은 살짝 옅어진다)을, PC에서는 노트북을 보인다. 바탕색은 나누지 않는다.
  return <section className={`login-showcase flex flex-col ${wide ? 'gap-[32px]' : 'gap-[10px]'} ${className}`} aria-label="화면 예시" data-scene={scene}>
    <div className={`relative ${wide ? '' : 'h-[291px] overflow-clip [mask-image:linear-gradient(to_bottom,#000_97%,transparent)]'}`}>
      {/* 설명은 바깥 요소에 둔다. inert인 안쪽에 두면 접근성 트리에서 함께 빠진다. */}
      <div ref={stage} role="img" aria-label={`${APP_NAME} 앱 예시 화면: 공지 목록에서 공지를 열어 ${wide ? '저장하고' : '나와 맞는지 보고'}, 마감 전에 알림을 받는 모습`} className="showcase-stage select-none" onClick={reduced ? undefined : toggle}
        onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHovered(true); }} onPointerLeave={() => setHovered(false)}>
        <div inert>
          {wide ? <Laptop scene={scene} beat={beat} theme={theme} className="w-full" /> : <Phone scene={scene} beat={beat} theme={theme} className="relative mx-auto w-[228px]" />}
        </div>
      </div>
      {reduced ? null : <div className="absolute inset-x-0 top-0 flex justify-center">
        <button type="button" className="showcase-toggle sr-only focus-visible:not-sr-only focus-visible:min-h-[44px]! focus-visible:rounded-md focus-visible:border focus-visible:border-line focus-visible:bg-surface focus-visible:px-[16px]! focus-visible:text-[14px] focus-visible:font-semibold focus-visible:text-ink" onClick={toggle}>
          {playing ? '예시 화면 멈추기' : '예시 화면 다시 보기'}
        </button>
      </div>}
    </div>
    {/* 누르는 것이 아닌 글자다. 세 문장은 늘 문서에 있다. 저절로 바뀌는 것은 따로 낭독하지 않는다. */}
    {wide ? <div className="grid grid-cols-3 gap-x-[24px]">
      {SCENES.map((item, i) => {
        const on = reduced || i === scene;
        return <p key={item.name} data-on={on} className={`showcase-caption m-0 break-keep [transition:color_200ms_ease-out] motion-reduce:[transition:none] ${on ? 'text-ink' : 'text-ink-3'}`}>
          <Bar on={on} ms={reduced ? undefined : SCENE_MS[i]} running={running} className="mb-[12px]" />
          <b className={`block text-[18px] leading-[26px] tracking-[-0.01em] ${on ? 'font-bold text-accent' : 'font-medium'}`}>{item.name}</b>
          <span className="mt-[4px] block text-[14px] leading-[22px]">{item.lines[0]} <br />{item.lines[1]}</span>
        </p>;
      })}
    </div> : <div className={`${reduced ? 'flex flex-col gap-[12px]' : 'grid'}`}>
      {reduced ? null : <span aria-hidden="true" className="showcase-bars mb-[10px] grid grid-cols-3 gap-x-[8px]">{SCENES.map((item, i) => <span key={item.name} className={`text-[15px] leading-[22px] ${i === scene ? 'font-bold text-accent' : 'font-medium text-ink-3'}`}><Bar on={i === scene} ms={SCENE_MS[i]} running={running} className="mb-[8px]" />{item.name}</span>)}</span>}
      {SCENES.map((item, i) => <p key={item.name} data-on={reduced || i === scene} className={`showcase-caption m-0 [grid-area:2/1] [transition:opacity_200ms_ease-out] motion-reduce:[transition:none] ${reduced || i === scene ? 'opacity-100' : 'opacity-0'}`}>
        <b className={reduced ? 'block text-[17px] leading-[24px] font-bold text-ink' : 'sr-only'}>{item.name} </b>
        <span className="block text-[16px] leading-[24px] text-ink-2 break-keep text-balance">{item.lines.join(' ')}</span>
      </p>)}
    </div>}
  </section>;
}
