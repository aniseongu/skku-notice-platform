import { INLINE_LINK_BUTTON } from './cls';

/** 키가 없을 때 AI 결과가 들어갈 자리에 두는 한 줄: 설명 문장 뒤에 밑줄 글자 [AI 키 연결하기]가 이어진다(요약 자리·인턴십 요건 자리 공용). */
export function AiConnectHint({ text, connect, label = 'AI 연결 안내' }: { text: string; connect: () => void; label?: string }) {
  return <section className="ai-hint mt-[12px]" aria-label={label}>
    <p className="m-0 text-[14px] leading-[21px] text-ink-2 break-keep text-pretty">{text}<span aria-hidden className="mx-[2px] text-ink-3"> ·</span><button type="button" className={INLINE_LINK_BUTTON} onClick={connect}>AI 키 연결하기</button></p>
  </section>;
}
