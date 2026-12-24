// 모집 공고만 올리러 온 사람의 화면. 첫 설정(전공 등)을 묻지 않고 올리기와 내 글 상태만 둔다.
import type { AppController } from './app-controller';
import { ClubFormHost } from './club-form-host';
import { MyClubPosts } from './club-my-posts';
import { GHOST_BUTTON, SECTION_TITLE, SOLID_BUTTON, TEXT_BUTTON } from './cls';
import { BrandLockup } from './notice-layout';

export function ClubOnlyScreen({ app }: { app: AppController }) {
  return <div className="club-only flex min-h-dvh flex-col bg-bg text-ink">
    <main className="mx-auto flex w-full max-w-[36rem] flex-1 flex-col gap-[24px] px-[20px] pt-[calc(16px+env(safe-area-inset-top))] pb-[calc(24px+env(safe-area-inset-bottom))]">
      <div className="flex items-center justify-between gap-[12px]">
        <BrandLockup symbolClass="size-[32px]" wordmarkClass="h-[19.5px] w-[35.7px]" />
        <button type="button" className={TEXT_BUTTON} disabled={app.authBusy} onClick={() => { void app.signOut(); }}>로그아웃</button>
      </div>
      <h1 className="m-0 text-[22px] leading-[31px] font-bold">동아리·학회 모집 공고</h1>
      <button type="button" className={SOLID_BUTTON} onClick={() => app.openClubForm()}>공고 올리기</button>
      <section aria-labelledby="club-only-posts">
        <h2 id="club-only-posts" className={SECTION_TITLE}>내가 올린 글</h2>
        <MyClubPosts app={app} />
      </section>
      <button type="button" className={`${GHOST_BUTTON} mt-auto`} onClick={() => app.leaveClubOnly()}>내 공지도 받아 볼래요</button>
    </main>
    <ClubFormHost app={app} />
    <div className="toast fixed bottom-[calc(16px+env(safe-area-inset-bottom))] left-1/2 z-[4] w-max max-w-[calc(100%-32px)] [transform:translateX(-50%)] rounded-lg border border-line bg-toast px-[20px] py-[14px] text-[15px] leading-[22px] font-medium text-on-toast [box-shadow:var(--shadow-pop)]" role="status" hidden={!app.toast}>{app.toast}</div>
  </div>;
}
