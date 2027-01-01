// 로그인 화면의 제품 예시. 화면 속 그림은 우리 앱을 지어낸 공지로 직접 찍은 것이다(scripts/capture-showcase.mjs).
// 기기 틀 참고(MIT): Magic UI iphone.tsx(https://github.com/magicuidesign/magicui)의 이어지는 둥근 모서리와 금속 테두리,
// devices.css(https://github.com/picturepan2/devices.css)의 MacBook 뚜껑·하판 비율. 애플 로고·제품 이름·글꼴·배경화면은 쓰지 않는다.
// 금속 색과 명암(그라데이션)은 토큰에 없어 아래 상수로 모았고 기기 틀 안에서만 쓴다(사용자 요청에 따른 예외).
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { APP_NAME } from './brand';
import { SPOTS } from './showcase-spots';
import { LOOP, SCENE_AT, playShowcase } from './showcase-motion';

const METAL = {
  rim: ['#d9d6cf', '#8f8b83', '#f1eee8', '#aaa69e', '#918d85', '#b0aca4', '#e8e5de', '#807c75', '#bcb8b0'],
  rimStops: [0, 0.02, 0.055, 0.15, 0.5, 0.88, 0.95, 0.985, 1],
  edge: '#77736c', key: '#a5a199', keyEdge: '#6d6a64', glass: '#050506', lens: '#121a2e',
  lid: '#0c0c0e', lidEdge: '#85888d',
  lights: ['#ff5f57', '#febc2e', '#28c840'],
};

const SCENES: { name: string; lines: [string, string] }[] = [
  { name: '모아보기', lines: ['학과·장학·동아리', '공지를 한곳에서 봐요'] },
  { name: '맞춤 확인', lines: ['내 학과·학년에 맞는지', 'AI가 이유와 함께 알려 줘요'] },
  { name: '마감 알림', lines: ['저장한 공지는 마감\u00a0전에', '알림으로 알려 줘요'] },
];
const TITLE = '겨울방학 소프트웨어 인턴 모집 안내';

type Theme = 'auto' | 'light' | 'dark';
const shot = (name: string, scheme: 'light' | 'dark') => `showcase/${name}-${scheme}.webp?v=17`;

/** 앱에서 고른 테마를 따른다. 자동이면 브라우저가 기기 설정에 맞는 한 장만 받는다. */
function Shot({ name, theme, width, height }: { name: string; theme: Theme; width: number; height: number }) {
  const image = <img src={shot(name, theme === 'dark' ? 'dark' : 'light')} alt="" width={width} height={height} decoding="async" fetchPriority="low" draggable={false} className="block size-full" />;
  return theme === 'auto' ? <picture><source media="(prefers-color-scheme: dark)" srcSet={shot(name, 'dark')} />{image}</picture> : image;
}

type Rect = readonly [left: number, top: number, width: number, height: number];
const at = ([left, top, width, height]: Rect) => ({ left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` });

/** 그림에서 네모 하나만 오려 제자리에 둔다. */
function Slice({ of: [left, top, width, height], children, ...rest }: { of: Rect; children: ReactNode; 'data-m'?: string; className?: string }) {
  return <div {...rest} className={`absolute overflow-clip ${rest.className ?? ''}`} style={at([left, top, width, height])}>
    <div className="absolute" style={{ left: `${-left / width * 100}%`, top: `${-top / height * 100}%`, width: `${10000 / width}%`, height: `${10000 / height}%` }}>{children}</div>
  </div>;
}

/** 공지 목록: 줄마다 조각을 내어 하나씩 들어오고, 묶음째 내려간다. */
function Rows({ kind, theme, width, height }: { kind: 'phone' | 'pc'; theme: Theme; width: number; height: number }) {
  const cuts = [0, ...SPOTS[kind].cuts];
  return <div data-m={kind === 'pc' ? 'scroll' : undefined} className="absolute bg-surface" style={at(SPOTS[kind].rows)}>
    {cuts.slice(1).map((end, i) => <Slice key={end} data-m={`row-${i}`} of={[0, cuts[i], 100, end - cuts[i]]}><Shot name={`${kind}-rows`} theme={theme} width={width} height={height} /></Slice>)}
  </div>;
}

/** 글자를 덮고 있다가 왼쪽부터 걷히는 판. 이유와 요약이 쓰이는 것처럼 보인다. */
const Cover = ({ name, spot: [left, top, width, height], className }: { name: string; spot: Rect; className: string }) =>
  <span data-m={name} className={`absolute origin-right [transform:scaleX(0)] ${className}`} style={at([left - 0.3, top - 0.4, width + 1, height + 0.8])} />;

/** 상세 위에 얹는 것: 이유·요약이 쓰이고, 이유 줄을 짚고, 저장 단추가 눌려 바뀐다. */
function DetailMarks({ kind, theme, paper }: { kind: 'phone' | 'pc'; theme: Theme; paper: string }) {
  const { reason, summary, save } = SPOTS[kind];
  return <>
    <Cover name="reason" spot={reason} className={paper} />
    {summary.map((line, i) => <Cover key={line[1]} name={`summary-${i}`} spot={line} className={paper} />)}
    <span data-m="mark" className="showcase-reason absolute origin-left rounded-sm bg-accent opacity-0" style={at([reason[0] - 0.8, reason[1] - 0.8, reason[2] + 1.6, reason[3] + 1.6])} />
    <span data-m="ring" className="absolute rounded-pill border-2 border-accent opacity-0" style={at(save)} />
    <span data-m="saved" className="showcase-saved absolute opacity-0" style={at(save)}><Shot name={`${kind}-save`} theme={theme} width={88} height={88} /></span>
  </>;
}

/** 저장한 날과 알림이 오는 날 사이가 건너뛴다는 표시. */
const Days = ({ className }: { className: string }) =>
  <div className="absolute inset-0 grid place-items-center"><span data-m="days" className={`showcase-days rounded-pill bg-ink px-[1.2em] py-[0.55em] font-bold text-surface opacity-0 ${className}`}>11일 뒤</span></div>;

/** 저장한 공지의 마감 알림. 왼쪽 설치 아이콘, 문구는 실제 푸시(push_collection.py compose_message의 days_before)와 같다. 3일 전과 하루 전, 오전에 간다. */
function Push({ className }: { className: string }) {
  return <div data-m="push" className={`showcase-push absolute flex items-start gap-[0.7em] rounded-[1.2em] border border-line bg-surface px-[0.8em] py-[0.7em] leading-[1.4] opacity-0 [box-shadow:var(--shadow-pop)] ${className}`}>
    <img src="icon-192.png" alt="" width="192" height="192" className="size-[2.9em] flex-none rounded-[0.65em] border border-line" />
    <div className="min-w-0 flex-1">
      <p className="m-0 flex items-start gap-[0.5em] font-bold text-ink break-keep"><span className="min-w-0 flex-1">{TITLE}</span><span className="flex-none text-[0.85em] font-normal text-ink-2">지금</span></p>
      <p className="m-0 text-ink break-keep">마감까지 3일 남았어요</p>
      <p className="m-0 text-ink-2 break-keep">소프트웨어학과 공지</p>
    </div>
  </div>;
}

/** 지금 장면이 얼마나 지났는지 차오르는 선. 누르는 것이 아니다. 멈추면 그 자리에 선다. */
const Bar = ({ index, className = '' }: { index: number; className?: string }) =>
  <span aria-hidden="true" className={`showcase-bar block h-[3px] overflow-hidden rounded-pill bg-line ${className}`}>
    <span data-m={`bar-${index}`} className="block size-full origin-left rounded-pill [transform:scaleX(0)] bg-accent" />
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
function Phone({ theme, className }: { theme: Theme; className: string }) {
  const id = useId();
  const app = 'absolute inset-x-0 top-[6.18%] h-[91.53%]';
  return <div data-m="camera" className={`showcase-phone aspect-[436/904] origin-top ${className}`}>
    <div className="absolute top-[1.66%] left-[3.9%] h-[96.68%] w-[92.2%] overflow-hidden rounded-[15.4%/7.1%] bg-surface [container-type:inline-size]">
      <div data-m="under" className="absolute inset-0 bg-bg">
        <div className={app}>
          <div data-m="scroll" className="absolute inset-0">
            <Shot name="phone-list" theme={theme} width={603} height={1200} />
            <Rows kind="phone" theme={theme} width={603} height={1569} />
            <span data-m="press" className="absolute bg-ink opacity-0" style={at(SPOTS.phone.hero)} />
          </div>
        </div>
        <div className="absolute inset-x-0 top-0 h-[6.18%] bg-bg" />
      </div>
      <div data-m="detail" className="showcase-detail absolute inset-0 bg-surface opacity-0">
        <div className={app}>
          <Shot name="phone-detail" theme={theme} width={603} height={1200} />
          <span data-m="later" className="showcase-dday absolute opacity-0" style={at(SPOTS.phone.dday)}><Shot name="phone-dday" theme={theme} width={603} height={36} /></span>
          <DetailMarks kind="phone" theme={theme} paper="bg-bg" />
        </div>
      </div>
      <div className={app}>
        <div data-m="cursor" className="absolute inset-0 opacity-0"><span data-m="tap" className="absolute -mt-[5cqw] -ml-[5cqw] block size-[10cqw] rounded-pill border-2 border-surface bg-ink/35 [box-shadow:var(--shadow-pop)]" /></div>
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
      <div className="absolute inset-x-0 top-0 h-[60%]"><Days className="text-[length:max(12px,5cqw)]" /></div>
      <Push className="inset-x-[2.5%] top-[7.9%] text-[length:max(9px,3.6cqw)]" />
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
function Laptop({ theme, className }: { theme: Theme; className: string }) {
  return <div className={`showcase-laptop [container-type:inline-size] ${className}`}>
    <div className="rounded-[2cqw] border p-[0.9cqw]" style={{ background: METAL.lid, borderColor: METAL.lidEdge }}>
      <div className="relative aspect-[1180/658] overflow-hidden rounded-[1.1cqw] bg-surface [container-type:inline-size]">
        <div className="absolute inset-x-0 bottom-0 h-[94.53%] overflow-clip">
          <div data-m="camera" className="showcase-camera absolute inset-0 origin-top-left">
            <Shot name="pc-list" theme={theme} width={1600} height={843} />
            {/* 목록은 머리 아래에서만 움직인다. */}
            <div className="absolute inset-x-0 bottom-0 overflow-clip" style={{ top: `${SPOTS.pc.rows[1]}%` }}>
              <div className="absolute inset-x-0 bottom-0" style={{ height: `${10000 / (100 - SPOTS.pc.rows[1])}%` }}>
                <Rows kind="pc" theme={theme} width={1264} height={1014} />
                <span data-m="press" className="absolute bg-ink opacity-0" style={at(SPOTS.pc.hero)} />
              </div>
            </div>
            <div data-m="beside" className="absolute inset-0 opacity-0" style={{ clipPath: `inset(0 ${100 - SPOTS.pc.pane[0]}% 0 0)` }}><Shot name="pc-detail" theme={theme} width={1600} height={843} /></div>
            <div data-m="detail" className="showcase-detail absolute inset-0 opacity-0">
              <Slice of={SPOTS.pc.pane}><Shot name="pc-detail" theme={theme} width={1600} height={843} /></Slice>
            </div>
            <div data-m="later" className="showcase-later absolute inset-0 opacity-0"><Shot name="pc-later" theme={theme} width={1600} height={843} /></div>
            <div data-m="marks" className="absolute inset-0 opacity-0"><DetailMarks kind="pc" theme={theme} paper="bg-bg" /></div>
            <div data-m="cursor" className="absolute inset-0 opacity-0">
              <span data-m="ripple" className="absolute -mt-[1.6cqw] -ml-[1.6cqw] block size-[3.2cqw] rounded-pill bg-accent opacity-0" />
              <svg data-m="tap" className="absolute block w-[2.3cqw] origin-top-left overflow-visible" viewBox="0 0 20 24" aria-hidden="true"><path d="M1 1v18.500l4.900-4.600 3.200 7.500 3.500-1.500-3.200-7.300h6.800z" className="fill-ink stroke-surface" strokeWidth="1.600" strokeLinejoin="round" /></svg>
            </div>
          </div>
          <Days className="text-[length:2.4cqw]" />
          <Push className="top-[1.5%] right-[1%] w-[42%] text-[length:1.9cqw]" />
        </div>
        <div className="absolute inset-x-0 top-0 flex h-[5.47%] items-center border-b border-line bg-sunken">
          <span className="flex gap-[0.6cqw] pl-[1.2cqw]">{METAL.lights.map((color) => <span key={color} className="size-[0.95cqw] rounded-pill" style={{ background: color }} />)}</span>
          <span className="absolute left-1/2 w-[30%] -translate-x-1/2 rounded-[0.6cqw] bg-surface text-center text-[length:1.3cqw] leading-[1.8] text-ink-2">skku-notice-platform.pages.dev</span>
        </div>
      </div>
    </div>
  </div>;
}

/** 공지 하나의 이야기를 제품 영상처럼 되풀이한다: 공지가 모이고, 눌러 열고, 이유와 요약이 쓰이고, 저장하고, 마감 알림이 온다.
 * 시간표는 showcase-motion.ts 하나다. 기기를 누르면 멈추고(재생 표시가 뜬다) 다시 누르면 이어 간다. 키보드에는 초점이 왔을 때만 보이는 단추를 둔다. */
export function LoginShowcase({ wide, theme, className = '' }: { wide: boolean; theme: Theme; className?: string }) {
  const root = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const film = useRef<Animation[]>([]);
  const time = useRef(0);
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [scene, setScene] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [inView, setInView] = useState(false);
  const [pageShown, setPageShown] = useState(() => !document.hidden);
  const [ready, setReady] = useState(false);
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
  // 첫 그림을 그리기 전에 처음 상태를 잡는다. 폭이나 움직임 설정이 바뀌면 보던 시각에서 새로 만든다.
  useLayoutEffect(() => {
    const made = root.current ? playShowcase(root.current, { wide, reduced, from: time.current }) : [];
    film.current = made;
    return () => { time.current = Number(made[0]?.currentTime ?? 0) % LOOP; made.forEach((animation) => animation.cancel()); };
  }, [wide, reduced]);
  // 그림을 다 받은 뒤에 시작한다. 느리거나 받지 못하면 2.5초만 기다린다.
  useEffect(() => {
    let live = true;
    const start = () => { if (live) setReady(true); };
    const timer = window.setTimeout(start, 2500);
    void Promise.allSettled([...stage.current?.querySelectorAll('img') ?? []].map((image) => image.decode())).then(start);
    return () => { live = false; window.clearTimeout(timer); };
  }, []);
  const running = ready && playing && inView && pageShown;
  useEffect(() => {
    film.current.forEach((animation) => { if (running) animation.play(); else animation.pause(); });
    if (!running) return;
    const look = window.setInterval(() => {
      const now = Number(film.current[0]?.currentTime ?? 0) % LOOP;
      setScene(SCENE_AT.filter((from) => now >= from).length - 1);
    }, 100);
    return () => window.clearInterval(look);
  }, [running, wide, reduced]);
  const toggle = () => setPlaying(!playing);
  // 휴대폰에서는 휴대폰(아래 끝은 살짝 옅어진다)을, PC에서는 노트북을 보인다. 바탕색은 나누지 않는다.
  return <section ref={root} className={`login-showcase flex flex-col ${wide ? 'gap-[32px]' : 'gap-[10px]'} ${className}`} aria-label="화면 예시" data-scene={scene}>
    <div className={`relative ${wide ? '' : 'h-[291px] overflow-clip [mask-image:linear-gradient(to_bottom,#000_97%,transparent)]'}`}>
      {/* 설명은 바깥 요소에 둔다. inert인 안쪽에 두면 접근성 트리에서 함께 빠진다. */}
      <div ref={stage} role="img" aria-label={`${APP_NAME} 앱 예시 화면: 공지 목록에서 공지를 열어 ${wide ? '저장하고' : '나와 맞는지 보고'}, 마감 전에 알림을 받는 모습`} className="showcase-stage select-none" onClick={toggle}>
        <div inert>
          {wide ? <Laptop theme={theme} className="w-full" /> : <Phone theme={theme} className="relative mx-auto w-[228px]" />}
        </div>
        {playing ? null : <span aria-hidden="true" className={`showcase-paused absolute left-1/2 grid size-[56px] -translate-1/2 place-items-center rounded-pill bg-ink/75 text-surface ${wide ? 'top-1/2' : 'top-[146px]'}`}><svg className="ml-[3px] size-[22px]" viewBox="0 0 20 20" fill="currentColor"><path d="M3 2.200v15.600L17.500 10z" /></svg></span>}
      </div>
      <div className="absolute inset-x-0 top-0 flex justify-center">
        <button type="button" className="showcase-toggle sr-only focus-visible:not-sr-only focus-visible:min-h-[44px]! focus-visible:rounded-md focus-visible:border focus-visible:border-line focus-visible:bg-surface focus-visible:px-[16px]! focus-visible:text-[14px] focus-visible:font-semibold focus-visible:text-ink" onClick={toggle}>
          {playing ? '예시 화면 멈추기' : '예시 화면 다시 보기'}
        </button>
      </div>
    </div>
    {/* 누르는 것이 아닌 글자다. 세 문장은 늘 문서에 있다. 저절로 바뀌는 것은 따로 낭독하지 않는다. */}
    {wide ? <div className="grid grid-cols-3 gap-x-[24px]">
      {SCENES.map((item, i) => {
        const on = i === scene;
        return <p key={item.name} data-on={on} className={`showcase-caption m-0 break-keep [transition:color_200ms_ease-out] ${on ? 'text-ink' : 'text-ink-3'}`}>
          <Bar index={i} className="mb-[12px]" />
          <b className={`block text-[18px] leading-[26px] tracking-[-0.01em] ${on ? 'font-bold text-accent' : 'font-medium'}`}>{item.name}</b>
          <span className="mt-[4px] block text-[14px] leading-[22px]">{item.lines[0]} <br />{item.lines[1]}</span>
        </p>;
      })}
    </div> : <div className="grid">
      <span aria-hidden="true" className="showcase-bars mb-[10px] grid grid-cols-3 gap-x-[8px]">{SCENES.map((item, i) => <span key={item.name} className={`text-[15px] leading-[22px] ${i === scene ? 'font-bold text-accent' : 'font-medium text-ink-3'}`}><Bar index={i} className="mb-[8px]" />{item.name}</span>)}</span>
      {SCENES.map((item, i) => <p key={item.name} data-on={i === scene} className={`showcase-caption m-0 [grid-area:2/1] [transition:opacity_200ms_ease-out] ${i === scene ? 'opacity-100' : 'opacity-0'}`}>
        <b className="sr-only">{item.name} </b>
        <span className="block text-[16px] leading-[24px] text-ink-2 break-keep text-balance">{item.lines.join(' ')}</span>
      </p>)}
    </div>}
  </section>;
}
