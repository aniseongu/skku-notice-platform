// 브라우저에 남는 개인 UI 상태를 계정별로 구분한다. 서버 측 권한 검사의 대체가 아니다.
let owner = 'guest';
export function setLocalOwner(userId: string | null): void {
  owner = userId ? `user:${userId}` : 'guest';
}
export function localKey(key: string): string {
  return `platform:${owner}:${key}`;
}
/** 계정을 직접 지정해 만드는 키. 비동기 작업이 끝나는 시점의 현재 계정이 아니라 요청한 계정에 쓰기 위해 쓴다. */
export function localKeyFor(userId: string, key: string): string {
  return `platform:user:${userId}:${key}`;
}
/** 계정을 삭제했을 때 이 기기에 남은 그 계정의 기록(저장·읽음·키워드·화면 설정)만 지운다. 다른 계정과 로그인 전 기록은 그대로 둔다. */
export function clearLocalFor(userId: string): void {
  if (!userId) return;
  const prefix = localKeyFor(userId, '');
  try { for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key); } catch { /* 저장소를 못 쓰면 지울 것도 없다 */ }
}
