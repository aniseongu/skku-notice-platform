import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
// 로그인 전용 화면. 로그인하기 전에는 앱의 어떤 부분도 보이지 않고 이 화면만 뜬다.
import { CHEVRON_RIGHT, TEXT_BUTTON } from './cls';
import { BrandLockup } from './notice-layout';
import type { AppController } from './app-controller';
import { InstallBanner } from './install-banner';
import { LoginShowcase } from './login-showcase';
import { SiteNote } from './site-note';
import { LOGIN_IDLE_EVENT } from './app-update';

// 출처: https://developers.google.com/identity/branding-guidelines
export const GoogleG = () => <svg className="flex-none w-[20px] h-[20px]" width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
</svg>;

export const LOADING_TEXT_DELAY_MS = 0;
/** 기다리는 화면. 로그인 확인과 내 정보 불러오기가 같은 문구, 같은 자리라 이어서 기다려도 화면이 한 번만 보인다.
 * 문구는 첫 프레임부터 바로 보이고, 기다리는 동안 단계가 바뀌어도 사라지거나 바뀌지 않는다(사용자 결정 2026-12-09: 새로고침하면 바로 '불러오고 있어요'가 뜨는 구조). 배경은 도착할 화면의 본문 색이다. */
// 한 번의 기다림 동안 화면 단계가 바뀌어 이 화면이 다시 그려져도 시간을 이어 센다(문구가 떴다 사라졌다 다시 뜨지 않게).
// 마지막으로 사라진 지 150ms가 넘으면 새로운 기다림으로 본다.
let waitStart = 0;
let waitEnd = 0;
export function LoginStatus({ text = '불러오는 중' }: { text?: string }) {
  const [shown, setShown] = useState(() => {
    const now = performance.now();
    if (!waitStart || now - waitEnd > 150) waitStart = now;
    return now - waitStart >= LOADING_TEXT_DELAY_MS;
  });
  useEffect(() => {
    waitEnd = performance.now();
    const left = LOADING_TEXT_DELAY_MS - (waitEnd - waitStart);
    const timer = left > 0 ? window.setTimeout(() => setShown(true), left) : undefined;
    return () => { if (timer) window.clearTimeout(timer); waitEnd = performance.now(); };
  }, []);
  return <div className="flex min-h-dvh items-center justify-center bg-surface px-[24px]"><div role="status" className={`text-center ${shown ? '' : 'invisible'}`}><p className="m-0 text-[15px] leading-[22px] text-ink-2">{text}</p></div></div>;
}

/** 기존 화면 안에서 진입 조회를 하는 동안에도 로그인 때와 같은 화면을 보여 준다.
 * 대화상자의 top layer로 메뉴와 사이드바의 입력 및 낭독도 함께 막는다. */
export function FullScreenPending() {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);
  return createPortal(<>
    <style>{'body:has(dialog[data-page-loading][open]) { overflow: hidden } body:has(dialog[data-page-loading][open]) #app { visibility: hidden }'}</style>
    <dialog ref={dialog} data-page-loading aria-busy="true" aria-label="불러오는 중" onCancel={(event) => event.preventDefault()}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none border-0 bg-surface p-0 text-ink">
      <LoginStatus />
    </dialog>
  </>, document.body);
}

const WIDE = matchMedia('(min-width: 960px)');
const onWide = (notify: () => void) => { WIDE.addEventListener('change', notify); return () => WIDE.removeEventListener('change', notify); };

export function LoginScreen({ app }: { app: AppController }) {
  const wide = useSyncExternalStore(onWide, () => WIDE.matches);
  const busy = app.authBusy;
  const idle = !busy && !app.authError;
  useEffect(() => { if (idle) window.dispatchEvent(new Event(LOGIN_IDLE_EVENT)); }, [idle]);
  useEffect(() => { void app.checkServiceStopped(); }, [app]);   // 서비스가 멈춰 있으면 로그인 대신 모아 둔 공지를 보여 준다
  // 모집 공고만 올리러 온 사람의 길. 로그인한 뒤 첫 설정 없이 바로 올린다. 휴대폰에서는 예시 아래, PC에서는 왼쪽 묶음 끝에 둔다.
  const clubPost = <button type="button" className={`${TEXT_BUTTON} inline-flex items-center min-h-[44px] -ml-[8px] px-[8px]!`} disabled={busy} onClick={() => { void app.signIn(true); }}>동아리·학회 모집 공고 올리기<span className={`ml-[4px] ${CHEVRON_RIGHT}`} aria-hidden="true" /></button>;
  // 거절 안내는 같은 뜻인 가입 조건 줄의 자리에 뜬다. 말이 겹치지 않고 아래도 밀리지 않는다.
  const rejected = app.authError.includes('@g.skku.edu');
  // 토스 첫 화면 구성(TDS Top: 28px 제목, 17px 설명, 단추 하나)을 따른다. 휴대폰은 로그인이 먼저이고 예시는 그 아래다.
  // 960px부터는 두 단이다(휴대폰 브라우저의 PC 모드가 보통 980px라 앱의 1080px보다 낮게 잡는다): 왼쪽 로그인 묶음, 오른쪽 예시. 두 단 모두 위에서 정한 자리에 두어, 거절 안내가 떠도 제목과 단추가 움직이지 않는다.
  // 720px부터는 body가 스크롤되지 않으므로(desktop.css) 낮은 창과 확대에서도 끝까지 내려가게 여기서 스크롤한다. 설치 앱의 제목 막대 높이(--wco-h)는 뺀다.
  // 서비스 정보는 맨 아래에 둔다. PC에서는 로그인 칸의 끝이며, 로고는 노트북 위, 이 안내는 장면 설명 끝과 높이를 맞춘다. 처리방침은 여기서 굵게 잇고, 약관은 위 동의 문장에 있어 다시 적지 않는다.
  const note = <SiteNote links={['privacy', 'contact', 'source']} strong="privacy" start className={wide ? 'mt-auto pt-[24px]' : 'w-full self-center px-[20px] min-[720px]:max-w-[460px] pt-[8px] pb-[calc(8px_+_env(safe-area-inset-bottom))]'} />;
  return <div data-login={idle ? 'idle' : 'busy'} className="flex flex-col bg-bg max-[719px]:min-h-dvh min-[720px]:h-[calc(100dvh_-_var(--wco-h,0px))] min-[720px]:overflow-y-auto">
    <div className="flex flex-col w-full min-[960px]:flex-1 px-[20px] min-[720px]:max-w-[460px] min-[720px]:self-center min-[720px]:pt-[48px] min-[960px]:grid min-[960px]:max-w-[1360px] min-[960px]:grid-cols-[clamp(304px,26vw,372px)_minmax(0,1fr)] min-[960px]:content-center min-[960px]:portrait:content-start min-[960px]:gap-x-[clamp(40px,5.5vw,88px)] min-[960px]:px-[40px] min-[960px]:pt-[24px] min-[960px]:portrait:pt-[64px] min-[960px]:pb-[8vh]">
      <div className="min-[960px]:flex min-[960px]:flex-col min-[960px]:items-start">
        {/* 맨 위에 앱 아이콘과 이름(사용자 요청: 아이콘은 보여야 한다). */}
        <div className="mb-[4px] pt-[calc(16px_+_env(safe-area-inset-top))] min-[720px]:mb-[14px] min-[720px]:pt-0"><BrandLockup symbolClass="size-[42px] min-[960px]:size-[48px]" wordmarkClass="h-[23px] w-[42.1px] min-[960px]:h-[26px] min-[960px]:w-[47.6px]" className="-ml-[3px] gap-[8px]" /></div>
        <h1 className="m-0 text-[28px] leading-[38px] font-bold tracking-[-0.02em] overflow-visible text-clip whitespace-normal break-keep min-[720px]:text-[30px] min-[720px]:leading-[40px]">성균관대 공지<br />한곳에서 모아보기</h1>
        <p className="m-0 mt-[8px] text-[17px] leading-[26px] font-medium text-ink-2 break-keep text-balance">학과 공지부터 인턴 공고까지<br />마감 알림도 함께</p>
        {/* 단추는 앱의 강조색을 쓴다(사용자 요청). G는 색을 바꾸지 않고 흰 바탕 위에 둔다. */}
        <button type="button" className="mt-[24px] flex items-center justify-center gap-[10px] w-full h-[56px] border-0 rounded-md bg-accent text-on-accent text-[17px] font-semibold [@media(hover:hover)]:[&:hover:not(:disabled)]:opacity-90 [&:active:not(:disabled)]:opacity-80 disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2" disabled={busy} aria-busy={busy} onClick={() => { void app.signIn(); }}>
          {busy ? null : <span className="grid size-[28px] flex-none place-items-center rounded-sm bg-[#fff]"><GoogleG /></span>}
          <span>{busy ? 'Google로 이동 중' : 'Google로 계속하기'}</span>
        </button>
        <div className="mt-[8px] empty:hidden">
          {app.authError && !rejected ? <p className="m-0 text-[14px] leading-[20px] text-danger break-keep text-balance" role="alert">{app.authError}</p> : null}
        </div>
        {/* 로그인 앞에는 꼭 필요한 두 줄만 둔다. 처리방침 링크는 맨 아래 사이트 안내에 있다. */}
        <p className="signup-terms m-0 mt-[14px] text-[13px] leading-[20px] text-ink-2 break-keep">
          {rejected ? <span className="block text-[14px] leading-[20px] text-danger" role="alert"><svg className="mr-[5px] inline-block size-[16px] align-[-3px]" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.5" /><path d="M8 4.75v3.75M8 11.1v.1" /></svg>{app.authError}</span>
            : <span className="block text-[14px] leading-[20px] text-ink">@g.skku.edu 계정만 가입 가능</span>}
          <span className="mt-[6px] block"><a className="inline-block pr-[4px] py-[13px] -mr-[4px] -my-[13px] text-ink" href="./terms.html">이용약관</a>에 동의하고 로그인 · 만 14세 이상</span>
        </p>
        {wide ? <><div className="mt-[16px]">{clubPost}</div>{note}</> : null}
      </div>
      <LoginShowcase wide={wide} theme={app.theme} className="mt-[20px] min-[960px]:mt-0" />
      {wide ? null : <div className="mt-[16px]">{clubPost}</div>}
    </div>
    <InstallBanner app={app} inline />
    {wide ? null : note}
  </div>;
}
