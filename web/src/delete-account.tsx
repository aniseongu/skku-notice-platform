import { useEffect, useId, useRef, useState } from 'react';
import { GHOST_BUTTON } from './cls';
import { OverlaySheet } from './overlay-sheet';

type Account = { busy: boolean; error: string; remove: () => void };

/** 계정 삭제: 되돌릴 수 없어서 설정 맨 아래에 작게 따로 두고, 창(휴대폰은 아래 시트, PC는 가운데 작은 창)에서 한 번 더 확인한다.
 * 안전한 "닫기"가 왼쪽, 실행이 오른쪽이고 너비가 같다. 열면 "닫기"에 초점을 둬서 Enter로 바로 지워지지 않게 한다. */
export function DeleteAccount({ account, className = '' }: { account?: Account; className?: string }) {
  const [confirming, setConfirming] = useState(false);
  if (!account) return null;
  return <div className={`delete-account ${className} flex flex-col items-start pt-[8px] pb-[24px]`}>
    {/* 계정 삭제는 공통 위험 단추의 예외다(사용자 지시 2026-11-17): 눈에 덜 띄는 회색 밑줄 글자로 둔다. */}
    <button type="button" className="text-button [@media(hover:hover)]:hover:text-ink active:text-ink min-h-[44px] self-start rounded-sm border-0 bg-transparent px-0 py-[10px] text-[13px] font-medium text-ink-3 underline underline-offset-[3px]"
      onClick={(event) => { event.currentTarget.focus(); setConfirming(true); }}>계정 삭제</button>
    {confirming ? <Confirm account={account} onClose={() => setConfirming(false)} /> : null}
  </div>;
}

function Confirm({ account, onClose }: { account: Account; onClose: () => void }) {
  const helpId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const busy = useRef(account.busy);
  busy.current = account.busy;
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => { closeRef.current?.focus(); }, []);
  const leaving = useRef(false);   // 닫기를 연달아 눌러도 뒤로 가기는 한 번만 부른다(두 번이면 설정까지 벗어난다).
  // 뒤로 가기로도 창만 닫히게 창 몫의 방문 기록을 하나 둔다. 삭제 중이면 닫지 않고 다시 둔다.
  useEffect(() => {
    const push = () => history.pushState({ ...history.state, deleteSheet: true }, '');
    if (!history.state?.deleteSheet) push();
    const onPop = () => { if (busy.current) { leaving.current = false; push(); } else close.current(); };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const dismiss = () => {
    if (busy.current || leaving.current) return;
    leaving.current = true;
    history.back();
  };
  return <OverlaySheet title="계정을 삭제할까요?" descriptionId={helpId} centered onClose={dismiss}>
    {/* 삭제 중에는 Esc로도 닫히지 않는다. */}
    <div onKeyDown={(event) => { if (event.key === 'Escape' && busy.current) event.preventDefault(); }}>
      <p id={helpId} className="mt-[8px] mb-0 text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">계정 정보는 지워지고 되돌릴 수 없어요. 공개한 모집 글은 사진 없이 남으니, 지우려면 먼저 내려 주세요</p>
      {account.error ? <p className="field-note error mt-[12px] mb-0 text-[14px] leading-[20px] text-danger" role="alert">{account.error}</p> : null}
      {/* 누르는 동안에도 초점이 창 안에 남게 disabled 대신 aria-disabled를 쓴다. */}
      <div className="mt-[20px] grid grid-cols-2 gap-[8px]">
        <button type="button" ref={closeRef} className={`${GHOST_BUTTON} min-h-[48px] aria-disabled:text-ink-3`} aria-disabled={account.busy} onClick={dismiss}>닫기</button>
        <button type="button" className="solid-button danger inline-flex min-h-[48px] items-center justify-center whitespace-nowrap rounded-md border-0 bg-danger-fill px-[16px] text-[15px] font-semibold text-[oklch(0.99_0.005_25)] select-none aria-disabled:opacity-60 [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))]"
          aria-disabled={account.busy} onClick={() => { if (!busy.current) account.remove(); }}>{account.busy ? '삭제하고 있어요' : '삭제하기'}</button>
      </div>
    </div>
  </OverlaySheet>;
}
