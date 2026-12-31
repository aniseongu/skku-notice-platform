// 로그인 화면의 제품 예시. 기기 틀은 Magic UI(MIT, https://magicui.design)의 safari.tsx, iphone.tsx 구성을 참고해 div와 토큰 색으로 단순화했다.
// 예시 공지는 모두 지어낸 것이다.
import { useEffect, useRef, useState } from 'react';
import { APP_NAME } from './brand';
import { GHOST_BUTTON } from './cls';
import { SegmentedChoice } from './segmented-choice';

const SCENE_MS = 4000;
const TAP_MS = 3000;
const SCENES = [
  { name: '모아보기', caption: '성균관대 공지 모아보기, 학과 공지부터 장학, 인턴, 동아리·학회 소식까지 한곳에서 봐요' },
  { name: '맞춤 확인', caption: '인턴·현장실습 공고는 지원 자격과 마감일을 바로 확인해요' },
  { name: '마감 알림', caption: '관심 있는 공지는 알림으로 바로 받아 봐요' },
];
// 세 장면은 공지 하나의 이야기다: 목록의 첫 줄을 열어 보고, 같은 공지가 알림으로 온다.
const TITLE = '겨울방학 소프트웨어 인턴 모집 안내';
const ROWS = [
  { meta: '소프트웨어학과 채용/모집', title: TITLE, day: 'D-14' },
  { meta: '성균관대 장학', title: '2학기 교외 장학생 모집 안내', day: 'D-12' },
  { meta: '현장실습', title: '하계 현장실습 참여 기업 안내', day: '' },
  { meta: '소프트웨어융합대학', title: '학부생 연구 프로그램 참가 안내', day: 'D-9' },
  { meta: '성균관대 행사', title: '진로 탐색 특강 참가자 모집', day: 'D-5' },
];
const SUMMARY = ['서울 사무실에서 8주 동안 일해요', '3학년 이상 재학생이 지원할 수 있어요', '이력서와 포트폴리오를 내면 돼요'];
const MENU = ['성대 공지', '인턴 공고', '동아리·학회', '저장'];

/** 지금 장면만 보인다. 감춘 장면도 자리를 지켜 틀 크기가 바뀌지 않는다. */
const layer = (on: boolean) => `absolute inset-0 overflow-hidden [transition:opacity_200ms_ease-out] motion-reduce:[transition:none] ${on ? 'opacity-100' : 'opacity-0'}`;

/** `tap`이면 장면 끝 무렵(3초 뒤) 첫 줄이 눌린 면이 되어 다음 장면에서 여는 것이 보인다. 서거나 다시 가면 처음부터 센다. */
function Rows({ on, tap = false }: { on: boolean; tap?: boolean }) {
  return <>
    <p className="m-0 px-[12px] py-[7px] text-[14px] leading-[20px] font-bold text-ink">성대 공지</p>
    {ROWS.map((row, i) => <div key={row.title} style={{ transitionDelay: on ? `${i * 120}ms` : '0ms' }}
      className={`border-t border-line [transition:opacity_240ms_ease-out,translate_240ms_ease-out] motion-reduce:[transition:none] ${on ? 'translate-y-0 opacity-100' : 'translate-y-[8px] opacity-0'}`}>
      <div className={`px-[12px] py-[8px] ${i === 0 ? `showcase-pick ${tap ? 'bg-sunken' : ''}` : ''}`}>
        <p className="m-0 flex justify-between gap-[8px] text-[11px] leading-[16px] text-ink-3"><span>{row.meta}</span><span className="font-bold text-ink">{row.day}</span></p>
        <p className="m-0 text-[13px] leading-[19px] font-semibold text-ink break-keep">{row.title}</p>
      </div>
    </div>)}
  </>;
}

function Detail() {
  return <div className="px-[12px] py-[8px]">
    <p className="m-0 text-[11px] leading-[16px] text-ink-3">소프트웨어학과 채용/모집</p>
    <p className="m-0 mt-[2px] text-[15px] leading-[20px] font-bold text-ink break-keep">{TITLE}</p>
    <p className="m-0 mt-[6px] text-[13px] leading-[18px] text-ink-2 break-keep"><b className="mr-[4px] font-bold text-accent">해당</b>소프트웨어학과 학생이 지원할 수 있는 개발 인턴이에요</p>
    <p className="m-0 mt-[4px] text-[13px] leading-[18px] font-semibold text-ink">마감 1월 15일 (금) <b className="ml-[4px]">D-14</b></p>
    <div className="mt-[10px] border-t border-line pt-[8px]">
      <p className="m-0 text-[12px] leading-[17px] font-bold text-ink">세 줄 요약</p>
      {SUMMARY.map((line) => <p key={line} className="m-0 mt-[4px] text-[13px] leading-[18px] text-ink-2 break-keep">{line}</p>)}
    </div>
    <div className="mt-[10px] border-t border-line pt-[12px]">
      <div className="h-[8px] w-full rounded-sm bg-sunken" />
      <div className="mt-[8px] h-[8px] w-[88%] rounded-sm bg-sunken" />
      <div className="mt-[8px] h-[8px] w-[64%] rounded-sm bg-sunken" />
    </div>
  </div>;
}

/** 알림 카드. 모양과 문구 형식은 NoticeExample(실제 알림)을 따른다. */
function Push({ on }: { on: boolean }) {
  return <div className={`absolute inset-x-[6px] top-[4px] rounded-lg border border-line bg-surface px-[10px] py-[8px] [box-shadow:var(--shadow-pop)] [transition:translate_240ms_cubic-bezier(0.32,0.72,0,1),opacity_240ms_ease-out] motion-reduce:[transition:none] ${on ? 'translate-y-0 opacity-100 delay-300' : '-translate-y-full opacity-0'}`}>
    <p className="m-0 flex justify-between text-[11px] leading-[15px] text-ink-2"><span className="font-semibold text-ink">{APP_NAME}</span><span>지금</span></p>
    <p className="m-0 mt-[2px] text-[13px] leading-[18px] font-semibold text-ink break-keep">[소프트웨어학과] {TITLE}</p>
    <p className="m-0 text-[12px] leading-[17px] font-medium text-ink break-keep">소프트웨어학과 학생이 지원할 수 있는 개발 인턴이에요</p>
    <p className="m-0 text-[12px] leading-[17px] text-ink-2">관심 키워드 인턴, <span className="whitespace-nowrap">1월 15일(금) 마감이에요</span></p>
  </div>;
}

function Scenes({ scene, tap }: { scene: number; tap: boolean }) {
  return <div className="relative min-h-0 flex-1">
    <div className={layer(scene === 0)}><Rows on={scene === 0} tap={tap} /></div>
    <div className={layer(scene === 1)}><Detail /></div>
    <div className={layer(scene === 2)}>
      <div className="opacity-40"><Rows on /></div>
      <Push on={scene === 2} />
    </div>
  </div>;
}

/** 좁은 화면은 휴대폰 윗부분만, 1080px부터는 PC 창 앞 오른쪽 아래에 휴대폰이 겹친다. */
function Devices({ scene, tap }: { scene: number; tap: boolean }) {
  return <div className="pointer-events-none relative h-[180px] select-none min-[1080px]:h-[470px]" role="img" aria-label={`${APP_NAME} 앱 예시 화면`} inert>
    <div className="absolute top-0 left-0 hidden h-[380px] w-[500px] flex-col overflow-hidden rounded-lg border border-line bg-surface min-[1080px]:flex">
      <div className="flex h-[32px] flex-none items-center gap-[6px] border-b border-line bg-sunken px-[12px]">
        {[0, 1, 2].map((dot) => <span key={dot} className="size-[8px] rounded-pill bg-ink-3 opacity-40" />)}
        <span className="ml-[12px] w-[200px] rounded-sm bg-surface text-center text-[11px] leading-[18px] text-ink-3">{APP_NAME}</span>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="w-[96px] flex-none border-r border-line px-[8px] py-[8px]">
          <p className="m-0 mb-[8px] px-[6px] text-[14px] leading-[20px] font-bold text-ink">{APP_NAME}</p>
          {MENU.map((item, i) => <p key={item} className={`m-0 rounded-sm px-[6px] py-[5px] text-[12px] leading-[17px] ${i === 0 ? 'bg-sunken font-bold text-ink' : 'text-ink-2'}`}>{item}</p>)}
        </div>
        <div className="flex w-[248px] flex-col"><Scenes scene={scene} tap={tap} /></div>
      </div>
    </div>
    <div className="absolute top-0 left-1/2 h-full w-[272px] -translate-x-1/2 rounded-t-[34px] border border-b-0 border-ink-3 bg-sunken px-[6px] pt-[6px] min-[1080px]:top-auto min-[1080px]:right-0 min-[1080px]:bottom-0 min-[1080px]:left-auto min-[1080px]:h-[420px] min-[1080px]:w-[236px] min-[1080px]:translate-x-0 min-[1080px]:rounded-[34px] min-[1080px]:border-b min-[1080px]:pb-[6px]">
      <div className="flex h-full flex-col overflow-hidden rounded-t-[28px] bg-surface min-[1080px]:rounded-[28px]">
        <div className="flex h-[24px] flex-none items-center justify-center"><span className="h-[14px] w-[64px] rounded-pill bg-line" /></div>
        <Scenes scene={scene} tap={tap} />
      </div>
    </div>
  </div>;
}

export function LoginShowcase({ className = '' }: { className?: string }) {
  const root = useRef<HTMLElement>(null);
  const [scene, setScene] = useState(0);
  const [playing, setPlaying] = useState(() => !matchMedia('(prefers-reduced-motion: reduce)').matches);
  // 마우스를 올려 둔 동안만 잠시 선다. 터치는 떠나는 일이 없어 굳으므로 세지 않는다.
  const [hovered, setHovered] = useState(false);
  const [inView, setInView] = useState(true);
  const [pageShown, setPageShown] = useState(() => !document.hidden);
  useEffect(() => {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const onReduced = () => { if (reduced.matches) setPlaying(false); };
    const onVisibility = () => setPageShown(!document.hidden);
    const observer = new IntersectionObserver((entries) => setInView(entries[entries.length - 1].isIntersecting));
    if (root.current) observer.observe(root.current);
    reduced.addEventListener('change', onReduced);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer.disconnect();
      reduced.removeEventListener('change', onReduced);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  const running = playing && !hovered && inView && pageShown;
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => setScene((scene + 1) % SCENES.length), SCENE_MS);
    return () => window.clearTimeout(timer);
  }, [running, scene]);
  const [tap, setTap] = useState(false);
  useEffect(() => {
    if (!running || scene !== 0) return;
    const timer = window.setTimeout(() => setTap(true), TAP_MS);
    return () => { window.clearTimeout(timer); setTap(false); };
  }, [running, scene]);
  return <section ref={root} className={`login-showcase ${className}`} aria-label="화면 예시" data-scene={scene}
    onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHovered(true); }} onPointerLeave={() => setHovered(false)}
    onFocus={(event) => { if (event.target.matches(':focus-visible')) setPlaying(false); }}>
    <Devices scene={scene} tap={tap} />
    <div className="grid border-t border-line pt-[8px] min-[1080px]:mt-[8px] min-[1080px]:border-t-0 min-[1080px]:pt-0">
      {SCENES.map((item, i) => <p key={item.name} className={`showcase-caption m-0 text-center text-[13px] leading-[19px] text-ink-2 break-keep text-balance [grid-area:1/1] ${i === scene ? '' : 'opacity-0'}`} aria-hidden={i !== scene}>{item.caption}</p>)}
    </div>
    <div className="mt-[8px] flex items-center justify-center gap-[8px]">
      <button type="button" className={`${GHOST_BUTTON} w-[44px] flex-none px-0!`} aria-label={playing ? '예시 화면 멈추기' : '예시 화면 다시 보기'} onClick={() => setPlaying(!playing)}>
        <svg className="size-[18px]" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
          {playing ? <path d="M7 5h3v14H7zM14 5h3v14h-3z" /> : <path d="M8 5v14l11-7z" />}
        </svg>
      </button>
      <SegmentedChoice label="예시 장면" touchHeight noWrap value={scene} options={SCENES.map((item, i) => [i, item.name] as const)}
        onPick={(picked) => { setScene(picked); setPlaying(false); }} />
    </div>
  </section>;
}
