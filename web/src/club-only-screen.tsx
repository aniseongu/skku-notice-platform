// 모집 공고만 올리러 온 사람의 화면. 첫 설정(전공 등)을 묻지 않고 올리기와 내 글 상태만 둔다.
import { useEffect, useState } from 'react';
import type { AppController } from './app-controller';
import type { MyClubPost } from './club-apply';
import { ClubFormHost } from './club-form-host';
import { DeleteAccount } from './delete-account';
import { MyClubPosts } from './club-my-posts';
import { GHOST_BUTTON, NOTE_TEXT, SECTION_TITLE, SOLID_BUTTON, TEXT_BUTTON, TOAST_PLACE, TOAST_SHELL, ERROR_TEXT } from './cls';
import { BrandLockup } from './notice-layout';
import { OverlaySheet } from './overlay-sheet';
import { SiteNote } from './site-note';
import { PolicyAsk } from './policy-sheet';
import { UpdateBar } from './update-bar';

/** 확인을 기다리는 글이 있으면 결과를 어떻게 알게 되는지. 알림 켜기는 권할 뿐이다. */
function ResultNotice({ app }: { app: AppController }) {
  if (!app.clubPosts.rows.some((post) => post.state === 'review' || post.state === 'edit_review')) return null;
  if (app.pushStatus === 'on') return <p className={NOTE_TEXT}>확인 결과는 알림으로 알려 드려요</p>;
  return <div className="flex flex-col items-start gap-[4px]">
    {app.pushStatus === 'off' || app.pushStatus === 'busy' ? <>
      <p className="m-0 text-[15px] leading-[22px]">올라가면 알려 드릴까요?</p>
      <button type="button" className={GHOST_BUTTON} disabled={app.pushStatus === 'busy'} onClick={() => { void app.enablePush(); }}>알림 받기</button>
      {app.pushError ? <p className={ERROR_TEXT} role="alert">{app.pushError}</p> : null}
    </> : null}
    <p className={NOTE_TEXT}>결과는 이 화면에서 볼 수 있어요</p>
  </div>;
}

/** 첫 설정 없이 공개된 내 글을 읽는다. */
function PostSheet({ app, post, onClose }: { app: AppController; post: MyClubPost; onClose: () => void }) {
  const [body, setBody] = useState<string | null | undefined>(undefined);
  useEffect(() => { void app.loadMyPostBody(post.noticeId!).then(setBody); }, [post.noticeId]);   // eslint-disable-line react-hooks/exhaustive-deps
  return <OverlaySheet title={post.title} onClose={onClose}>
    <p className="mt-[12px] mb-0 text-[15px] leading-[23px] whitespace-pre-line break-keep [overflow-wrap:anywhere]" role={body === undefined ? 'status' : undefined}>
      {body === undefined ? '불러오고 있어요' : body === null ? '글을 불러오지 못했어요' : body}</p>
  </OverlaySheet>;
}

export function ClubOnlyScreen({ app }: { app: AppController }) {
  const [peek, setPeek] = useState<MyClubPost | null>(null);
  return <div className="club-only flex min-h-dvh flex-col bg-bg text-ink">
    <main className="mx-auto flex w-full max-w-[36rem] flex-1 flex-col gap-[24px] px-[20px] pt-[calc(16px+env(safe-area-inset-top))] pb-[calc(24px+env(safe-area-inset-bottom))] min-[720px]:pb-[96px]">
      <div className="flex items-center justify-between gap-[12px]">
        <BrandLockup symbolClass="size-[32px]" wordmarkClass="h-[19.5px] w-[35.7px]" />
        <button type="button" className={TEXT_BUTTON} disabled={app.authBusy} onClick={() => { void app.signOut(); }}>로그아웃</button>
      </div>
      <h1 className="m-0 text-[22px] leading-[31px] font-bold">동아리·학회 모집 공고</h1>
      <button type="button" className={SOLID_BUTTON} onClick={() => app.openClubForm()}>모집 공고 올리기</button>
      <section aria-labelledby="club-only-posts">
        <h2 id="club-only-posts" className={SECTION_TITLE}>내가 올린 글</h2>
        <MyClubPosts app={app} onOpen={setPeek} />
      </section>
      <ResultNotice app={app} />
      <button type="button" className={`${GHOST_BUTTON} mt-auto`} onClick={() => app.leaveClubOnly()}>내 공지도 받아 볼래요</button>
      {/* 첫 설정을 하지 않아 설정에 갈 수 없는 계정이다. 약관·처리방침과 계정 삭제를 여기에 둔다. */}
      <div>
        <SiteNote links={['terms', 'privacy']} className="text-left! [&>div]:-mx-[6px] [&>div]:justify-start" />
        <DeleteAccount account={{ busy: app.accountBusy, error: app.accountError, remove: () => { void app.deleteAccount(); } }} />
      </div>
    </main>
    <ClubFormHost app={app} />
    {peek ? <PostSheet app={app} post={peek} onClose={() => setPeek(null)} /> : null}
    {/* 공고만 올리는 회원도 한 번은 본다. 글 목록을 읽은 뒤, 올리기 창과 글이 닫혀 있을 때만 띄워 글쓰기를 막지 않는다. */}
    <PolicyAsk app={app} blocked={app.clubFormOpen || app.clubFormAwaited || !!peek || app.clubPosts.status === 'idle' || app.clubPosts.status === 'loading'} />
    {app.clubFormOpen || peek ? null : <UpdateBar />}
    <div className={`toast ${TOAST_SHELL} ${TOAST_PLACE}`} role="status" hidden={!app.toast}>{app.toast}</div>
  </div>;
}
