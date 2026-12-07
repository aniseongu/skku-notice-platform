// AI 키가 없는 사용자에게 아래 시트로 연결을 권하는 규칙. 닫거나 연결하러 가면 2일 동안 다시 묻지 않는다(알림 패널과 같은 방식, 기록은 계정별).
const DAY = 24 * 60 * 60 * 1000;
export const AI_KEY_SHEET_WAIT_DAYS = 2;

/** 마지막으로 닫은 시각(밀리초 문자열)을 보고 다시 보일지 정한다. 기록이 없으면 보이고, 깨졌으면 보이지 않는다. */
export function aiKeySheetDue(raw: string | null, now: number): boolean {
  if (raw === null) return true;
  const at = Number(raw);
  if (!Number.isFinite(at)) return false;
  return now - at >= AI_KEY_SHEET_WAIT_DAYS * DAY;
}

/** 시트를 띄울지: 키가 없다고 확인됐고, AI가 필요한 순간(요약 자리가 빔)이며, 2일 규칙을 지났고, 다른 아래 시트·토스트가 없을 때만. */
export function aiKeySheetWanted(input: { keyMissing: boolean; summaryEmpty: boolean; due: boolean; otherSheetOpen: boolean; closed: boolean }): boolean {
  return input.keyMissing && input.summaryEmpty && input.due && !input.otherSheetOpen && !input.closed;
}
