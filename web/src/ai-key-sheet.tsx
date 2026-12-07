import { useEffect, useRef, useState } from 'react';
import { BOTTOM_SHEET_CARD, BOTTOM_SHEET_MOTION, BOTTOM_SHEET_PADDING, SHEET_GHOST_BUTTON, SHEET_SOLID_BUTTON } from './cls';
import type { AppController } from './app-controller';
import { AI_KEY_SHEET_BODY, AI_KEY_SHEET_OPEN_DELAY_MS, aiKeySheetArmable, aiKeySheetDismissals, aiKeySheetDue, aiKeySheetExhausted, aiKeySheetTitle, aiKeySheetWanted } from './ai-key-sheet-rule';

const storageKey = (userId: string) => `platform:ai-key-sheet:${userId}`;
const readAt = (userId: string): string | null => { try { return localStorage.getItem(storageKey(userId)); } catch { return null; } };
const countKey = (userId: string) => `platform:ai-key-sheet-closes:${userId}`;
const readCount = (userId: string): string | null => { try { return localStorage.getItem(countKey(userId)); } catch { return null; } };
const writeCount = (userId: string) => { try { localStorage.setItem(countKey(userId), String(aiKeySheetDismissals(readCount(userId)) + 1)); } catch { /* 세지 못하면 2일 규칙만 따른다 */ } };
const writeAt = (userId: string) => { try { localStorage.setItem(storageKey(userId), String(Date.now())); } catch { /* 저장하지 못하면 이번 방문 동안만 닫는다 */ } };

/** AI 키가 없는 사용자에게 한 번 올라오는 시트: 요약이 빈 공지를 열었을 때, 또는 앱을 열고 첫 목록이 보인 뒤 약 1.5초 지나서(둘이 같은 기록을 써 2일에 한 번만). 요약 자리의 한 줄 안내와는 별개다. */
export function AiKeySheet({ app, summaryEmpty, otherSheetOpen, listReady }: { app: AppController; summaryEmpty: boolean; otherSheetOpen: () => boolean; listReady: boolean }) {
  const userId = app.authUserId;
  const [closed, setClosed] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const [armed, setArmed] = useState(false);
  const [, setTick] = useState(0);
  const blockedNow = !!app.toast || otherSheetOpen();
  const base = { keyMissing: app.aiHintShown(), due: aiKeySheetDue(userId ? readAt(userId) : null, Date.now()), exhausted: !!userId && aiKeySheetExhausted(readCount(userId)), otherSheetOpen: blockedNow, closed };
  // 알림·설치 패널은 안쪽에서 닫혀 이 화면이 다시 그려지지 않을 수 있다. 다른 패널 때문에 기다리는 동안만 1초마다 다시 확인한다.
  const waitingOnPanel = !!userId && listReady && blockedNow && aiKeySheetArmable({ ...base, otherSheetOpen: false });
  useEffect(() => {
    if (!waitingOnPanel) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [waitingOnPanel]);
  const armable = !!userId && listReady && aiKeySheetArmable(base);
  useEffect(() => {
    if (!armable) { setArmed(false); return; }
    const timer = window.setTimeout(() => setArmed(true), AI_KEY_SHEET_OPEN_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [armable]);
  const shown = !!userId && aiKeySheetWanted({ ...base, summaryEmpty, openReady: armed });
  // 설정으로 이동(connect)은 2일 규칙만 쓰고 닫은 횟수에는 세지 않는다.
  const leave = (counted: boolean) => { if (userId) { writeAt(userId); if (counted) writeCount(userId); } app.clearAiWelcome(); setClosed(true); };
  const close = () => leave(true);
  useEffect(() => {
    if (!shown) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    const onDown = (event: PointerEvent) => { if (ref.current && !ref.current.contains(event.target as Node)) close(); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onDown); };
  });
  if (!shown) return null;
  return <section ref={ref} className={`ai-key-sheet ${BOTTOM_SHEET_CARD} ${BOTTOM_SHEET_PADDING} ${BOTTOM_SHEET_MOTION} min-[720px]:pb-[20px]`} aria-label="AI 키 연결 안내">
    <p className="m-0 text-[18px] leading-[25px] font-bold text-ink break-keep text-pretty">{aiKeySheetTitle(app.aiWelcomeUserId === userId)}</p>
    <p className="m-0 mt-[4px] text-[15px] leading-[22px] text-ink-2 break-keep text-balance">{AI_KEY_SHEET_BODY}</p>
    <button type="button" className={SHEET_SOLID_BUTTON} onClick={() => { leave(false); app.openSettings('keys'); }}>설정에서 연결하기</button>
    <button type="button" className={SHEET_GHOST_BUTTON} onClick={close}>나중에</button>
  </section>;
}

