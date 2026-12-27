import { useEffect, useId } from 'react';
import type { AppController } from './app-controller';
import { SHEET_SOLID_BUTTON } from './cls';
import { OverlaySheet } from './overlay-sheet';
import { GATEWAY, POLICY, policySince, policyTitle } from './policy-notice';

const LINK = 'inline-flex min-h-[44px] items-center text-[14px] font-medium text-ink-2 underline underline-offset-2';

/** 약관·처리방침이 바뀐다는 안내. 알리는 창이라 동의를 받지 않는다. 글은 새 창으로 열어 이 창이 그대로 남는다. */
export function PolicyAsk({ app, blocked }: { app: AppController; blocked: boolean }) {
  const descriptionId = useId();
  // 화면의 다른 효과(올리기 창 열기, 링크 공지 열기)가 먼저 돌도록 그린 뒤에 정한다.
  useEffect(() => { if (!blocked && !document.querySelector('dialog[open]')) app.openPolicy(); });
  if (!app.policyOpen) return null;
  const { main, gateway } = app.policyShowing;
  // 먼저 시행하는 창구 줄을 위에 둔다. 둘 다면 제목은 약관·처리방침 쪽이라, 묶음마다 첫 줄에 날짜를 붙인다.
  const both = Boolean(main && gateway);
  const dated = (notice: typeof POLICY | typeof GATEWAY, lines: string[]) => lines.map((line, index) => both && !index ? `${policySince(notice)} ${line}` : line);
  const items = [
    ...(gateway ? dated(GATEWAY, [...GATEWAY.changes]) : []),
    ...(main ? dated(POLICY, POLICY.changes.map((change) => change[main])) : []),
  ];
  return <OverlaySheet title={main ? policyTitle(main) : policyTitle(gateway ?? 'changed', GATEWAY)} descriptionId={descriptionId} onClose={app.dismissPolicy}>
    <ul id={descriptionId} className="m-0 mt-[8px] flex list-disc flex-col gap-[4px] pl-[18px] text-[15px] leading-[22px] text-ink-2 break-keep text-pretty">
      {items.map((item) => <li key={item}>{item}</li>)}
    </ul>
    <div className="mt-[8px] flex flex-wrap gap-x-[20px]">
      {main ? <a className={LINK} href="./terms.html" target="_blank" rel="noopener">이용약관</a> : null}
      <a className={LINK} href="./privacy.html" target="_blank" rel="noopener">개인정보 처리방침</a>
    </div>
    <button type="button" className={`${SHEET_SOLID_BUTTON} mt-[8px]!`} onClick={app.dismissPolicy}>확인했어요</button>
  </OverlaySheet>;
}
