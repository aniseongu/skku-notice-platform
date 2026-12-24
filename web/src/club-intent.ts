/** "모집 공고 올리기"로 들어온 사람의 뜻. 같은 탭의 sessionStorage에 두어 Google 로그인 왕복과 새로고침 뒤에도 남는다. */
export const CLUB_INTENT_KEY = 'club-post-intent';
/** 로그인하기 전의 뜻이 이보다 오래되면 버린다. */
export const CLUB_INTENT_TTL = 30 * 60_000;
/** userId는 로그인한 뒤에 붙는다. 그 뒤로는 그 계정의 것이다. */
export interface ClubIntent { at: number; userId?: string }
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const storage = (): Store | null => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };

export function writeClubIntent(userId?: string, now = Date.now(), store = storage()): void {
  try { store?.setItem(CLUB_INTENT_KEY, JSON.stringify(userId ? { at: now, userId } : { at: now })); } catch { /* 못 적으면 첫 설정부터 시작한다 */ }
}
export function clearClubIntent(store = storage()): void {
  try { store?.removeItem(CLUB_INTENT_KEY); } catch { /* 지울 수 없으면 둔다 */ }
}
/** 지금 계정이 이어 갈 뜻. 다른 계정의 것이거나 로그인 전에 오래 묵은 것은 지우고 null. */
export function readClubIntent(userId: string, now = Date.now(), store = storage()): ClubIntent | null {
  try {
    const value = JSON.parse(store?.getItem(CLUB_INTENT_KEY) ?? 'null') as ClubIntent | null;
    if (!value || typeof value.at !== 'number') return null;
    if (value.userId ? value.userId === userId : now - value.at <= CLUB_INTENT_TTL) return value;
    clearClubIntent(store);
  } catch { /* 읽을 수 없으면 없는 것으로 본다 */ }
  return null;
}

/** 계정에 묶인 뒤의 뜻은 탭을 닫아도 남게 계정별 localStorage에 둔다. left는 공지를 받겠다고 나간 것. */
export type ClubHome = 'only' | 'left';
const local = (): Store | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
export function readClubHome(userId: string, store = local()): ClubHome | null {
  try { const value = store?.getItem(`${CLUB_INTENT_KEY}:${userId}`); return value === 'only' || value === 'left' ? value : null; } catch { return null; }
}
export function writeClubHome(userId: string, value: ClubHome, store = local()): void {
  try { store?.setItem(`${CLUB_INTENT_KEY}:${userId}`, value); } catch { /* 못 적으면 올린 글이 있는지로 다시 알아낸다 */ }
}
