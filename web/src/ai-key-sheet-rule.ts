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

/** 앱을 연 뒤 첫 목록이 보이고 이 시간이 지나면(화면이 밀리거나 클릭을 가로막지 않도록) 공지를 열지 않아도 시트를 띄운다. */
export const AI_KEY_SHEET_OPEN_DELAY_MS = 1500;

/** 시트를 띄울지: 키가 없다고 확인됐고, AI가 필요한 순간(요약 자리가 빔) 또는 앱을 연 뒤 지연이 지났으며(openReady), 2일 규칙을 지났고, 다른 아래 시트·토스트가 없을 때만. */
export function aiKeySheetWanted(input: { keyMissing: boolean; summaryEmpty: boolean; openReady?: boolean; due: boolean; otherSheetOpen: boolean; closed: boolean }): boolean {
  return input.keyMissing && (input.summaryEmpty || !!input.openReady) && input.due && !input.otherSheetOpen && !input.closed;
}

/** 앱을 연 경로로 기다릴 수 있는 상태인지(타이머를 시작할 조건): 키 없음, 2일 규칙 통과, 다른 시트 없음, 아직 안 닫음. */
export function aiKeySheetArmable(input: { keyMissing: boolean; due: boolean; otherSheetOpen: boolean; closed: boolean }): boolean {
  return input.keyMissing && input.due && !input.otherSheetOpen && !input.closed;
}
