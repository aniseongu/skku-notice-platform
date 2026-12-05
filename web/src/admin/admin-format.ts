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
