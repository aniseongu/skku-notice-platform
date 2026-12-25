import { useEffect, useRef, useState } from 'react';
import { GHOST_BUTTON } from './cls';

/** 계정 삭제: 되돌릴 수 없어서 설정 맨 아래에 작게 따로 두고, 누르면 질문과 지워지는 것을 보여 준 뒤 한 번 더 확인한다.
 * 토스 확인창처럼 질문이 먼저, 안전한 "닫기"가 왼쪽, 실행이 오른쪽이다. 열면 "닫기"에 포커스를 둬서 Enter로 바로 지워지지 않게 한다. */
export function DeleteAccount({ account, className = '' }: { account?: { busy: boolean; error: string; remove: () => void }; className?: string }) {
  const [confirming, setConfirming] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (confirming) { opened.current = true; closeRef.current?.focus(); closeRef.current?.closest('.delete-confirm')?.scrollIntoView({ block: 'nearest' }); }
    else if (opened.current) { opened.current = false; triggerRef.current?.focus(); }
  }, [confirming]);
  if (!account) return null;
  return <div className={`delete-account ${className} flex flex-col items-start gap-[10px] pt-[8px] pb-[24px] [&_.text-button]:text-[13px] [&_.text-button]:font-medium [&_.text-button]:text-ink-3`}>
    {confirming ? <div className="delete-confirm mt-[16px] flex w-full flex-col items-stretch gap-[8px] rounded-lg bg-surface px-[var(--gutter)] py-[16px] [&_.inline-row]:mt-[4px] [&_.inline-row]:grid [&_.inline-row]:grid-cols-[1fr_1fr] min-[720px]:mt-[8px] min-[720px]:items-start min-[720px]:rounded-none min-[720px]:border-t min-[720px]:border-line min-[720px]:bg-transparent min-[720px]:px-0 min-[720px]:pt-[16px] min-[720px]:pb-0 min-[720px]:[&_.setting-help]:max-w-[34rem] min-[720px]:[&_.inline-row]:flex min-[720px]:[&_.inline-row_button]:min-w-[120px]" role="group" aria-labelledby="delete-account-title" aria-describedby="delete-account-help" aria-busy={account.busy}>
      <p id="delete-account-title" className="delete-title m-0 text-[15px] leading-[22px] font-semibold text-ink">계정을 삭제할까요?</p>
      <p id="delete-account-help" className="setting-help mt-[2px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]">구독, 키워드, 저장한 공지 같은 계정 정보가 삭제되고 되돌릴 수 없어요. 공개된 모집 글은 남으니, 지우려면 먼저 내려 주세요</p>
      <div className="inline-row flex flex-wrap gap-[8px] [&_.input]:min-w-0 [&_.input]:flex-[1_1_200px]">
        <button type="button" className={GHOST_BUTTON} ref={closeRef} disabled={account.busy} onClick={() => setConfirming(false)}>닫기</button>
        <button type="button" className="solid-button danger [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))] inline-flex items-center justify-center min-h-[44px] px-[16px] py-0 rounded-md border-0 bg-danger-fill text-[oklch(0.99_0.005_25)] text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] disabled:border disabled:border-line disabled:opacity-60" disabled={account.busy} onClick={account.remove}>{account.busy ? '삭제하고 있어요' : '삭제하기'}</button>
      </div>
    </div> : /* 계정 삭제는 공통 위험 단추의 예외다(사용자 지시 2026-11-17): 눈에 덜 띄는 회색 밑줄 글자로 둔다. */ <button type="button" className="text-button [@media(hover:hover)]:hover:text-ink active:text-ink self-start px-0 py-[10px] border-0 bg-transparent text-ink-2 text-[14px] font-semibold underline underline-offset-[3px]" ref={triggerRef} onClick={() => setConfirming(true)}>계정 삭제</button>}
    {account.error ? <p className="field-note error text-[14px] leading-[20px] text-danger" role="alert">{account.error}</p> : null}
  </div>;
}
