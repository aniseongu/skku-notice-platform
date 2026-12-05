import { del, get, set } from 'idb-keyval';

/* 관리자 캐시를 지우는 최소한의 부분. 본 번들에는 이것만 들어가고, 읽고 쓰는 코드(admin-cache.ts)는 관리자 화면 쪽 청크에 있다.
   지울 때마다 그 계정의 세대 번호를 올려, 지우기 전에 시작한 읽기가 늦게 끝나도 결과를 쓰지 못하게 한다. */
export const cacheKey = (userId: string) => `admin-cache:v2:${userId}`;
export const legacyCacheKey = (userId: string) => `admin-cache:v1:${userId}`;

export interface CacheIo { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; del(key: string): Promise<void> }
export const defaultIo: CacheIo = { get, set, del };

const generations = new Map<string, number>();
const listeners = new Set<(userId: string) => void>();
export const generationOf = (userId: string) => generations.get(userId) ?? 0;
/** 관리자 청크가 메모리 저장소를 비우려고 구독한다. */
export function onAdminCleared(listener: (userId: string) => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }

export async function clearAdminCache(userId: string, io: CacheIo = defaultIo): Promise<void> {
  generations.set(userId, generationOf(userId) + 1);
  for (const listener of listeners) listener(userId);
  try { await io.del(cacheKey(userId)); await io.del(legacyCacheKey(userId)); } catch { /* IndexedDB is optional. */ }
}
