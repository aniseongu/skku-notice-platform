import { useEffect, useId, useState } from 'react';
import type { AppController } from './app-controller';
import { SOLID_BUTTON } from './cls';
import { OverlaySheet } from './overlay-sheet';
import { markBoardRequestsSeen, unseenAddedBoardRequests, type BoardRequestState } from './shared-board-requests';

export function useBoardRequestNotice(app: AppController, userId: string | null) {
  const epoch = app.subscriptionsEpoch;
  const [result, setResult] = useState<{ userId: string; epoch: number; rows: BoardRequestState[] } | null>(null);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    let loading = false;
    const current = () => active && userId === app.authUserId && epoch === app.subscriptionsEpoch;
    const check = async () => {
      if (loading || !current()) return;
      loading = true;
      const rows = await app.listAddedBoardRequests(userId);
      loading = false;
      if (current()) setResult((previous) => !rows && previous?.userId === userId && previous.epoch === epoch
        ? previous : { userId, epoch, rows: rows ?? [] });
    };
    const onVisibility = () => { if (document.visibilityState === 'visible') void check(); };
    void check();
    document.addEventListener('visibilitychange', onVisibility);
    return () => { active = false; document.removeEventListener('visibilitychange', onVisibility); };
  }, [app, userId, epoch]);

  const ready = !!userId && result?.userId === userId && result.epoch === epoch;
  const rows = ready ? unseenAddedBoardRequests(userId, result.rows) : [];
  return {
    pending: !!userId && !ready,
    rows,
    dismiss: () => {
      if (!ready || userId !== app.authUserId || epoch !== app.subscriptionsEpoch) return;
      markBoardRequestsSeen(userId, rows);
      const dismissed = new Set(rows.map((row) => row.id));
      setResult((current) => current?.userId === userId && current.epoch === epoch
        ? { ...current, rows: current.rows.filter((row) => !dismissed.has(row.id)) } : current);
    },
  };
}

export function BoardRequestNotice({ rows, onClose }: { rows: BoardRequestState[]; onClose: () => void }) {
  const descriptionId = useId();
  return <OverlaySheet title="요청한 게시판이 추가됐습니다" descriptionId={descriptionId} onClose={onClose}>
    <div id={descriptionId} className="mt-[4px] text-[15px] leading-[22px] text-ink-2 break-keep wrap-anywhere">
      {/* 여러 개여도 한 문장으로 읽히게 첫 이름과 개수만 쓴다. */}
      <p>{rows.length === 1 ? `‘${rows[0].name}’ 공지를 이제 받습니다` : `‘${rows[0].name}’ 외 ${rows.length - 1}개 게시판 공지를 이제 받습니다`}</p>
    </div>
    <button type="button" className={`${SOLID_BUTTON} mt-[16px] w-full`} onClick={onClose}>확인</button>
  </OverlaySheet>;
}
