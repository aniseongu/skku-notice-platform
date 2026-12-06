import { useSyncExternalStore } from 'react';
import { TOAST_BUTTON_MAIN, TOAST_BUTTON_SUB, TOAST_PLACE, TOAST_SHELL } from './cls';
import { applyUpdate, dismissUpdate, subscribeUpdate, updateAvailable, updatePhase } from './app-update';

/** 목록과 상세를 밀지 않는 고정 알림 줄. */
export function UpdateBar() {
  const available = useSyncExternalStore(subscribeUpdate, updateAvailable, () => false);
  const phase = useSyncExternalStore(subscribeUpdate, updatePhase, () => 'idle' as const);
  if (!available) return null;
  // 아래 시트(알림 켜기·설치)가 열려 있는 동안은 알림 줄을 숨겨 한 화면에 질문 하나만 둔다. 시트가 닫히면 다시 보인다.
  // 토스트가 떠 있는 동안은 같은 자리를 쓰므로 기다렸다가 토스트가 사라지면 나타난다(겹치지 않는다).
  return <div className={`update-bar ${TOAST_PLACE} ${TOAST_SHELL} flex items-center gap-[4px] [notice-app:has(.toast:not([hidden]))_&]:hidden [notice-app:has(.push-sheet)_&]:hidden max-[719px]:[notice-app:has(.install-banner)_&]:hidden`} role="status">
    <span className="mr-[8px]">{phase === 'busy' ? '업데이트하고 있어요' : '새 버전이 나왔어요'}</span>
    {phase === 'busy' ? null : <>
      <button type="button" className={TOAST_BUTTON_MAIN} onClick={applyUpdate}>업데이트</button>
      <button type="button" className={`${TOAST_BUTTON_SUB} -mr-[8px]`} onClick={dismissUpdate}>나중에</button>
    </>}
  </div>;
}
