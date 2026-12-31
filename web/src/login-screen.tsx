import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
// 로그인 전용 화면. 로그인하기 전에는 앱의 어떤 부분도 보이지 않고 이 화면만 뜬다.
import { TEXT_BUTTON } from './cls';
import { BrandLockup } from './notice-layout';
import type { AppController } from './app-controller';
import { InstallBanner } from './install-banner';
import { LoginShowcase } from './login-showcase';
import { SiteNote } from './site-note';

// 출처: https://developers.google.com/identity/branding-guidelines
export const GoogleG = () => <svg className="flex-none w-[20px] h-[20px]" width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
</svg>;

export const SIGNUP_RULE = '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)만 쓸 수 있어요';
export const LOADING_TEXT_DELAY_MS = 0;
/** 기다리는 화면. 로그인 확인과 내 정보 불러오기가 같은 문구, 같은 자리라 이어서 기다려도 화면이 한 번만 보인다.
 * 문구는 첫 프레임부터 바로 보이고, 기다리는 동안 단계가 바뀌어도 사라지거나 바뀌지 않는다(사용자 결정 2026-12-09: 새로고침하면 바로 '불러오고 있어요'가 뜨는 구조). 배경은 도착할 화면의 본문 색이다. */
// 한 번의 기다림 동안 화면 단계가 바뀌어 이 화면이 다시 그려져도 시간을 이어 센다(문구가 떴다 사라졌다 다시 뜨지 않게).
// 마지막으로 사라진 지 150ms가 넘으면 새로운 기다림으로 본다.
let waitStart = 0;
let waitEnd = 0;
export function LoginStatus({ text = '불러오고 있어요' }: { text?: string }) {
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

export function LoginScreen({ app }: { app: AppController }) {
  const busy = app.authBusy;
  // 토스 첫 화면 구성(TDS Top: 위 그림, 28px 제목, 17px 설명, 아래 고정 단추 하나)을 따른다. 그림 자리에는 제품 예시를 둔다.
  // 1080px부터는 두 단이다: 왼쪽 로그인 묶음(가운데 세 줄), 오른쪽 예시.
  return <div className="flex flex-col min-h-dvh bg-bg">
    <div className="flex flex-1 flex-col w-full px-[20px] py-0 min-[720px]:my-auto min-[720px]:flex-none min-[720px]:max-w-[420px] min-[720px]:self-center min-[720px]:px-0 min-[720px]:py-[48px] min-[1080px]:grid min-[1080px]:max-w-[1008px] min-[1080px]:grid-cols-[380px_580px] min-[1080px]:grid-rows-[1fr_auto_auto_auto_1fr] min-[1080px]:gap-x-[48px] min-[1080px]:py-[16px]">
      {/* 맨 위에 앱 아이콘과 이름(사용자 요청: 아이콘은 보여야 한다), 그 아래 TDS Top의 그림 자리에 예시를 둔다. */}
      <div className="mb-[16px] pt-[calc(24px_+_env(safe-area-inset-top))] min-[720px]:mb-[28px] min-[720px]:pt-0 min-[1080px]:col-start-1 min-[1080px]:row-start-2"><BrandLockup symbolClass="size-[48px]" wordmarkClass="h-[26px] w-[47.6px]" className="gap-[8px]" /></div>
      <LoginShowcase className="min-[1080px]:col-start-2 min-[1080px]:row-start-1 min-[1080px]:row-span-5 min-[1080px]:self-center" />
      <div className="flex-1 pt-[20px] min-[720px]:flex-none min-[720px]:pt-[32px] min-[1080px]:col-start-1 min-[1080px]:row-start-3 min-[1080px]:pt-0">
        <h1 className="m-0 text-[28px] leading-[38px] font-bold tracking-[-0.02em] overflow-visible text-clip whitespace-normal break-keep min-[720px]:text-[30px] min-[720px]:leading-[40px]">필요한 성균관대 공지만<br />알려 줘요</h1>
        <p className="m-0 mt-[8px] text-[17px] leading-[26px] font-medium text-ink-2 break-keep text-balance">AI가 내 학과에 맞는지 확인하고 이유와 마감일을 함께 알려 줘요</p>
      </div>
      <div className="pt-[24px] pb-[calc(20px_+_env(safe-area-inset-bottom))] min-[720px]:mt-0 min-[720px]:pb-0 min-[1080px]:col-start-1 min-[1080px]:row-start-4">
        <div aria-live="polite" className="mb-[12px] empty:hidden">
          {app.authError ? <p className="m-0 text-[14px] leading-[20px] text-center text-danger break-keep" role="alert">{app.authError}</p> : null}
        </div>
        <button type="button" className="flex items-center justify-center gap-[10px] w-full h-[56px] border border-[light-dark(#747775,#8E918F)] rounded-md bg-[light-dark(#FFFFFF,#131314)] text-[light-dark(#1F1F1F,#E3E3E3)] text-[17px] font-semibold [@media(hover:hover)]:[&:hover:not(:disabled)]:bg-[light-dark(#F2F2F2,#1E1F20)] [&:active:not(:disabled)]:bg-[light-dark(#F2F2F2,#1E1F20)] disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2" disabled={busy} aria-busy={busy} onClick={() => { void app.signIn(); }}>
          {busy ? null : <GoogleG />}
          <span>{busy ? 'Google로 이동하고 있어요' : 'Google로 계속하기'}</span>
        </button>
        <p className="signup-note m-0 mt-[8px] rounded-md bg-sunken px-[12px] py-[8px] text-center text-[13px] leading-[19px] text-ink break-keep text-balance"><b className="font-semibold">{SIGNUP_RULE}</b><br /><span className="text-ink-2">이미 가입한 계정은 그대로 로그인하면 돼요</span></p>
        {/* 모집 공고만 올리러 온 사람의 길. 로그인한 뒤 첫 설정 없이 바로 올린다. */}
        <button type="button" className={`${TEXT_BUTTON} mt-[8px] min-h-[44px] w-full`} disabled={busy} onClick={() => { void app.signIn(true); }}>Google로 로그인하고 모집 공고 올리기</button>
        <p className="m-0 mt-[14px] text-[13px] leading-[20px] text-center text-ink-2 break-keep min-[720px]:text-[14px]">만 14세 이상만 가입할 수 있어요.<br />계속하면 <a className="inline-block px-[4px] py-[12px] -mx-[4px] -my-[12px] text-ink" href="./terms.html">이용약관</a>에 동의하는 거예요.<br /><a className="inline-block px-[4px] py-[12px] -mx-[4px] -my-[12px] text-ink" href="./privacy.html">개인정보 처리방침</a>도 확인해 주세요</p>
      </div>
    </div>
    <InstallBanner app={app} />
    {/* 서비스 정보는 화면 맨 아래에 둔다. PC에서는 창 바닥에 붙고, 휴대폰에서는 로그인 묶음 바로 아래다. 약관·처리방침은 위 동의 문장에 있어 다시 적지 않는다. */}
    <SiteNote links={['contact', 'source']} className="px-[20px] pt-[8px] pb-[calc(8px_+_env(safe-area-inset-bottom))]" />
  </div>;
}
