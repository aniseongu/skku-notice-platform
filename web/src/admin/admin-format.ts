/** 관리자 화면의 시각·크기 표시. 모두 한국 시간 기준 말투(3분 전, 12분 뒤). */
const MINUTE = 60_000;

export function ago(iso: string, now = Date.now()): string {
  const diff = now - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return '';
  if (diff < MINUTE) return '방금';
  if (diff < 60 * MINUTE) return `${Math.floor(diff / MINUTE)}분 전`;
  if (diff < 24 * 60 * MINUTE) return `${Math.floor(diff / (60 * MINUTE))}시간 전`;
  const days = Math.floor(diff / (24 * 60 * MINUTE));
  if (days < 30) return `${days}일 전`;
  return new Date(iso).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'short', day: 'numeric' });
}

/** 서버 dormant_user_ids(21)과 같은 값(21일). 서버 휴면은 '앱 사용 없음 AND 알림 기기 없음'이라, 기기가 있어 휴면이 아닌 오래 안 쓴 사람만 약한 배지로 구분한다. */
export const LONG_IDLE_DAYS = 21;
/** 휴면이 아닌데 마지막 사용이 LONG_IDLE_DAYS를 넘었으면 true. 사용 기록이 없거나 옛 응답(dormant 없음)이면 휴면 여부를 모르니 false로 둔다. */
export function isLongIdle(user: { dormant?: boolean; last_active_at: string | null }, now = Date.now()): boolean {
  if (user.dormant !== false || !user.last_active_at) return false;
  const diff = now - new Date(user.last_active_at).getTime();
  return Number.isFinite(diff) && diff > LONG_IDLE_DAYS * 24 * 60 * MINUTE;
}

export function until(iso: string, now = Date.now()): string {
  const diff = new Date(iso).getTime() - now;
  if (!Number.isFinite(diff)) return '';
  if (diff <= MINUTE) return '곧';
  if (diff < 60 * MINUTE) return `${Math.ceil(diff / MINUTE)}분 뒤`;
  return `${Math.round(diff / (60 * MINUTE))}시간 뒤`;
}

export function bytes(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)}GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)}MB`;
  return `${Math.max(1, Math.round(value / 1024))}KB`;
}
