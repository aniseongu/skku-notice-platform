// 연결한 AI 키 개수와 그에 따른 안내. 화면과 단위 시험이 같이 쓰는 순수 함수다.
interface KeyInfo { disabled: boolean }
interface ByokInfo { status: KeyInfo | null; ai?: { keys: KeyInfo[] } }

/** 연결한 AI 키 개수. Gemini 키는 따로 저장되어 있어 합치고, 끊긴 키는 세지 않는다. */
export function connectedAiKeys(model: { byok?: ByokInfo | null }): number {
  const byok = model.byok;
  return (byok?.status && !byok.status.disabled ? 1 : 0) + (byok?.ai?.keys.filter((key) => !key.disabled).length ?? 0);
}

/** 키가 하나도 없을 때만 무엇을 하면 되는지 말한다. */
export function aiKeysLead(count: number): string {
  return count <= 0 ? '하나 이상 연결하면 AI가 공지를 확인해 드려요' : '';
}

/** AI 키는 첫 설정의 필수가 아니라서(2026-11-18) 마지막 키도 지울 수 있다. 지우면 AI 요약·판정만 멈춘다. */
export function canRemoveKey(_key: KeyInfo, _usableCount: number): boolean {
  return true;
}
