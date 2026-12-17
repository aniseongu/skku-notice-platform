import { get, set, del } from 'idb-keyval';

// 내 판정·졸업요건처럼 "내 행이 천 개 넘게 쌓이고 가끔 몇 개만 바뀌는" 목록을 매번 처음부터 받지 않게 하는 증분 동기화.
// checkpoint(서버가 찍은 updated_at 중 가장 큰 값) + 겹침(overlap) 방식이다(RxDB·PowerSync 복제와 같은 생각):
// 커밋 순서가 시각과 조금 어긋나도 놓치지 않도록 checkpoint보다 2분 앞부터 다시 받고, 같은 id는 최신 행으로 덮어쓴다.
// 전체 다시 받기는 캐시가 없거나, 스키마 버전이 바뀌었거나, 24시간이 지났거나, 캐시가 깨졌을 때만 한다(삭제는 그때 반영된다).
export const DELTA_OVERLAP_MS = 2 * 60_000;
export const DELTA_FULL_MS = 24 * 3600_000;
export const DELTA_SCHEMA = 1;

export interface DeltaState<T> { rows: Map<string, T>; cursor: string | null; fullAt: number }
/** value가 null이면 그 행은 목록에서 뺀다(예: 다시 확인 요청으로 결과가 사라진 행). */
export interface DeltaRow<T> { id: string; updatedAt: string | null; value: T | null }
export type DeltaFetch<T> = (since: string | null) => Promise<DeltaRow<T>[]>;

const time = (value: string | null): number => { const t = value ? Date.parse(value) : NaN; return Number.isFinite(t) ? t : NaN; };

/** prev에 서버 변경분을 합친다. since가 null인 요청이 "전체"다. 실패하면 던진다(호출한 쪽이 이전 값을 그대로 쓴다). */
export async function syncDelta<T>(prev: DeltaState<T> | null, fetchRows: DeltaFetch<T>, now: number): Promise<DeltaState<T>> {
  // 행이 아직 하나도 없어 checkpoint가 없으면(빈 목록은 받기 싸다) 기기 시계에 기대지 않고 전체를 다시 받는다.
  const usable = prev && prev.cursor !== null && prev.fullAt <= now && now - prev.fullAt < DELTA_FULL_MS ? prev : null;
  if (!usable) {
    const rows = await fetchRows(null);
    const state: DeltaState<T> = { rows: new Map(), cursor: null, fullAt: now };
    for (const row of rows) { if (row.value !== null) state.rows.set(row.id, row.value); state.cursor = later(state.cursor, row.updatedAt); }
    return state;
  }
  const base = time(usable.cursor);
  if (Number.isNaN(base)) return syncDelta(null, fetchRows, now);
  const since = new Date(base - DELTA_OVERLAP_MS).toISOString();
  const rows = await fetchRows(since);
  const next: DeltaState<T> = { rows: new Map(usable.rows), cursor: usable.cursor, fullAt: usable.fullAt };
  for (const row of rows) {
    if (row.value === null) next.rows.delete(row.id); else next.rows.set(row.id, row.value);
    next.cursor = later(next.cursor, row.updatedAt);
  }
  return next;
}
function later(a: string | null, b: string | null): string | null {
  if (!b || Number.isNaN(time(b))) return a;
  return !a || time(b) > time(a) ? b : a;
}

type Store = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; del(key: string): Promise<void> };
const defaultStore: Store = { get, set, del };
const key = (kind: string, userId: string) => `mine-cache:v${DELTA_SCHEMA}:${kind}:${userId}`;
const KINDS = new Set<string>();
const generation = new Map<string, number>();
const memory = new Map<string, DeltaState<unknown>>();

function parse<T>(value: unknown): DeltaState<T> | null {
  const v = value as { version?: unknown; rows?: unknown; cursor?: unknown; fullAt?: unknown } | undefined;
  if (!v || v.version !== DELTA_SCHEMA || !Array.isArray(v.rows) || typeof v.fullAt !== 'number' || !(v.cursor === null || typeof v.cursor === 'string')) return null;
  if (!v.rows.every((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] !== null && typeof entry[1] === 'object')) return null;
  return { rows: new Map(v.rows as [string, T][]), cursor: v.cursor as string | null, fullAt: v.fullAt };
}

/** 계정별로 행과 checkpoint를 기기에 두는 증분 동기화 한 종류(판정, 졸업요건 등). */
export function deltaSource<T>(kind: string, store: Store = defaultStore) {
  KINDS.add(kind);
  return {
    /** 최신 목록. 실패하면 던진다. 같은 계정의 동시 호출 합치기·재시도는 호출하는 쪽(account-queries.ts의 TanStack Query)이 맡는다. */
    async load(userId: string, fetchRows: DeltaFetch<T>, now = Date.now()): Promise<Map<string, T>> {
      const k = key(kind, userId);
      const gen = generation.get(userId) ?? 0;
      {
        let prev = memory.get(k) as DeltaState<T> | undefined ?? null;
        if (!prev) { try { prev = parse<T>(await store.get(k)); } catch { prev = null; } }
        const next = await syncDelta(prev, fetchRows, now);
        if ((generation.get(userId) ?? 0) === gen) {   // 로그아웃·계정 삭제로 비운 뒤 늦게 돌아온 응답은 저장하지 않는다
          memory.set(k, next as DeltaState<unknown>);
          try { await store.set(k, { version: DELTA_SCHEMA, rows: [...next.rows], cursor: next.cursor, fullAt: next.fullAt }); } catch { /* IndexedDB는 없어도 된다 */ }
        }
        return next.rows;
      }
    },
  };
}

/** 이 계정의 증분 캐시를 모두 지운다(로그아웃·계정 삭제·계정 바뀜). 비운 뒤 도착하는 늦은 응답은 저장하지 않는다. */
export async function clearMineCache(userId: string, store: Store = defaultStore): Promise<void> {
  generation.set(userId, (generation.get(userId) ?? 0) + 1);
  for (const kind of KINDS) {
    memory.delete(key(kind, userId));
    try { await store.del(key(kind, userId)); } catch { /* IndexedDB는 없어도 된다 */ }
  }
}
