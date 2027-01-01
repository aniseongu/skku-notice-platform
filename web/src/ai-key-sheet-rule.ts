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

/** 시트를 닫아서(나중에·바깥·ESC) 보낸 횟수가 이만큼이면 더 띄우지 않고 밑줄 글자 안내만 남긴다. 설정으로 이동은 세지 않는다. */
export const AI_KEY_SHEET_MAX_DISMISSALS = 3;

/** 계정별로 저장한 닫은 횟수(문자열)를 읽는다. 없거나 깨졌으면 0이다. */
export function aiKeySheetDismissals(raw: string | null): number {
  const n = Number(raw);
  return raw !== null && Number.isInteger(n) && n > 0 ? n : 0;
}

/** 닫은 횟수가 상한에 닿았는지. */
export function aiKeySheetExhausted(raw: string | null): boolean {
  return aiKeySheetDismissals(raw) >= AI_KEY_SHEET_MAX_DISMISSALS;
}

/** 시트 문구. 첫 설정 직후(welcome)에는 첫 줄만 바뀐다. */
export const AI_KEY_SHEET_TITLE = 'AI 키를 연결하면 내게 맞는 공지만 골라 알려 줍니다';
export const AI_KEY_SHEET_TITLE_WELCOME = '첫 설정을 마쳤습니다. 맞춤 알림은 AI 키를 연결하면 받을 수 있습니다';
export const AI_KEY_SHEET_BODY = '무료로 만들 수 있습니다. 요약, 번역, 인턴십 판정도 내 AI 키로 처리됩니다.';
export const aiKeySheetTitle = (welcome: boolean): string => (welcome ? AI_KEY_SHEET_TITLE_WELCOME : AI_KEY_SHEET_TITLE);

/** 시트를 띄울지: 키가 없다고 확인됐고, AI가 필요한 순간(요약 자리가 빔) 또는 앱을 연 뒤 지연이 지났으며(openReady), 2일 규칙을 지났고, 다른 아래 시트·토스트가 없을 때만. */
export function aiKeySheetWanted(input: { keyMissing: boolean; summaryEmpty: boolean; openReady?: boolean; due: boolean; otherSheetOpen: boolean; closed: boolean; exhausted?: boolean }): boolean {
  return !input.exhausted && input.keyMissing && (input.summaryEmpty || !!input.openReady) && input.due && !input.otherSheetOpen && !input.closed;
}

/** 앱을 연 경로로 기다릴 수 있는 상태인지(타이머를 시작할 조건): 키 없음, 2일 규칙 통과, 다른 시트 없음, 아직 안 닫음. */
export function aiKeySheetArmable(input: { keyMissing: boolean; due: boolean; otherSheetOpen: boolean; closed: boolean; exhausted?: boolean }): boolean {
  return !input.exhausted && input.keyMissing && input.due && !input.otherSheetOpen && !input.closed;
}
