import { useEffect, useRef, useState } from 'react';
import { BOTTOM_SHEET_CARD, BOTTOM_SHEET_MOTION, BOTTOM_SHEET_PADDING, SHEET_GHOST_BUTTON, SHEET_SOLID_BUTTON } from './cls';
import type { AppController } from './app-controller';
import { AI_KEY_SHEET_OPEN_DELAY_MS, aiKeySheetArmable, aiKeySheetDue, aiKeySheetWanted } from './ai-key-sheet-rule';

const storageKey = (userId: string) => `platform:ai-key-sheet:${userId}`;
const readAt = (userId: string): string | null => { try { return localStorage.getItem(storageKey(userId)); } catch { return null; } };
const writeAt = (userId: string) => { try { localStorage.setItem(storageKey(userId), String(Date.now())); } catch { /* 저장하지 못하면 이번 방문 동안만 닫는다 */ } };

/** AI 키가 없는 사용자에게 한 번 올라오는 시트: 요약이 빈 공지를 열었을 때, 또는 앱을 열고 첫 목록이 보인 뒤 약 1.5초 지나서(둘이 같은 기록을 써 2일에 한 번만). 요약 자리의 한 줄 안내와는 별개다. */
export function AiKeySheet({ app, summaryEmpty, otherSheetOpen, listReady }: { app: AppController; summaryEmpty: boolean; otherSheetOpen: boolean; listReady: boolean }) {
  const userId = app.authUserId;
  const [closed, setClosed] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const [armed, setArmed] = useState(false);
  const base = { keyMissing: app.aiHintShown(), due: aiKeySheetDue(userId ? readAt(userId) : null, Date.now()), otherSheetOpen: otherSheetOpen || !!app.toast, closed };
  const armable = !!userId && listReady && aiKeySheetArmable(base);
  useEffect(() => {
    if (!armable) { setArmed(false); return; }
    const timer = window.setTimeout(() => setArmed(true), AI_KEY_SHEET_OPEN_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [armable]);
  const shown = !!userId && aiKeySheetWanted({ ...base, summaryEmpty, openReady: armed });
  const close = () => { if (userId) writeAt(userId); setClosed(true); };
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
    <p className="m-0 text-[18px] leading-[25px] font-bold text-ink break-keep text-pretty">AI 키를 연결하면 이 기능을 쓸 수 있어요</p>
    <p className="m-0 mt-[4px] text-[15px] leading-[22px] text-ink-2 break-keep text-balance">요약, 번역, 인턴십 판정은 내 AI 키로 처리돼요.</p>
    <button type="button" className={SHEET_SOLID_BUTTON} onClick={() => { close(); app.openSettings('keys'); }}>설정에서 연결하기</button>
    <button type="button" className={SHEET_GHOST_BUTTON} onClick={close}>나중에</button>
  </section>;
}

