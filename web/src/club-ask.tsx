import { useId, useLayoutEffect } from 'react';
import type { AppController } from './app-controller';
import { SHEET_GHOST_BUTTON, SHEET_SOLID_BUTTON } from './cls';
import { OverlaySheet } from './overlay-sheet';
import { updateAvailable } from './app-update';

/** 다른 창·패널이 떠 있는지(열려 있는 dialog, 아래 패널, 업데이트 줄). */
const PANELS = 'dialog[open], .push-sheet, .ai-key-sheet, .update-bar';   // 설치 배너는 이 창이 뜨면 숨으므로 막지 않는다

/** 동아리·학회 탭에 직접 들어온 방문에서 알림을 받을지 한 번 묻는다. blocked면 이번에는 넘기고 다음에 들어올 때 묻는다. */
export function ClubAsk({ app, blocked }: { app: AppController; blocked: boolean }) {
  const descriptionId = useId();
  // 그리기 전에 정해, 목록 위 안내 줄이 잠깐 보였다가 가려지지 않게 한다.
  useLayoutEffect(() => {
    if (!app.clubVisitPending) return;
    app.clubVisitPending = false;
    if (!blocked && app.pushStatus !== 'checking' && !updateAvailable() && !document.querySelector(PANELS)) app.openClubAsk();
  });
  if (!app.clubAskOpen) return null;
  return <OverlaySheet title="동아리 모집 글이 올라오면 알려 드릴까요?" descriptionId={descriptionId} onClose={app.closeClubAsk}>
    <p id={descriptionId} className="m-0 mt-[4px] text-[15px] leading-[22px] text-ink-2 break-keep text-balance">{app.pushStatus === 'off' ? '이 기기 알림이 켜져서 켜 둔 다른 공지 알림도 함께 와요' : '설정에서 언제든 바꿀 수 있어요'}</p>
    <div className="mt-[16px] grid grid-cols-2 gap-[8px]">
      <button type="button" className={`${SHEET_GHOST_BUTTON} mt-0!`} onClick={app.closeClubAsk}>괜찮아요</button>
      <button type="button" className={`${SHEET_SOLID_BUTTON} mt-0!`} onClick={() => { void app.acceptClubAlert(); }}>알림 받기</button>
    </div>
  </OverlaySheet>;
}
