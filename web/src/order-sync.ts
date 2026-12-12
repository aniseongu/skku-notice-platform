import { localKeyFor } from './local-scope.ts';
import { nextQueueRev } from './notice-state-sync.ts';

/**
 * 게시판·저장 순서의 기기 간 동기화 상태. 서버 열은 '미설정'과 '비움'을 구분하지 못하므로(빈 배열 하나뿐),
 * 이 기기가 서버 값을 한 번이라도 맞춘 적이 있는지(synced)와 아직 못 올린 변경(pending)으로 구분한다.
 */
export type OrderKind = 'board' | 'saved';
export interface OrderSyncState {
  synced: boolean;
  pending: { order: string[]; rev: number } | null;
  /** 마지막으로 읽거나 쓴 서버 토큰(갱신 시각, 문자열 그대로). 토큰 서버에서만 쓴다. undefined = 아직 모름. */
  token?: string | null;
}

const key = (kind: OrderKind) => `order-sync-${kind}`;

export function loadOrderSync(userId: string, kind: OrderKind): OrderSyncState {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(localKeyFor(userId, key(kind))) ?? 'null');
    if (!parsed || typeof parsed !== 'object') return { synced: false, pending: null };
    const { synced, pending } = parsed as { synced?: unknown; pending?: { order?: unknown; rev?: unknown } | null };
    const order = pending && Array.isArray(pending.order) && pending.order.every((id) => typeof id === 'string') ? pending.order as string[] : null;
    const token = (parsed as { token?: unknown }).token;
    return { synced: synced === true, pending: order && typeof pending?.rev === 'number' ? { order, rev: pending.rev } : null, ...(typeof token === 'string' || token === null ? { token } : {}) };
  } catch { return { synced: false, pending: null }; }
}

export function storeOrderSync(userId: string, kind: OrderKind, state: OrderSyncState): void {
  try { localStorage.setItem(localKeyFor(userId, key(kind)), JSON.stringify(state)); } catch { /* 못 써도 이번 실행 안에서만 보호한다 */ }
}

/** 이 기기에서 순서를 바꿨다. 올리기 전까지 서버 값보다 우선한다. 올릴 때 쓸 rev를 돌려준다. */
export function markOrderPending(userId: string, kind: OrderKind, order: string[]): number {
  const state = loadOrderSync(userId, kind);
  const rev = nextQueueRev();
  storeOrderSync(userId, kind, { ...state, pending: { order, rev } });
  return rev;
}

/** 올리기에 성공했다. 올린 뒤 또 바꾼 변경(rev가 다름)은 남긴다. */
export function settleOrderUpload(userId: string, kind: OrderKind, rev: number): void {
  const state = loadOrderSync(userId, kind);
  storeOrderSync(userId, kind, { ...state, synced: true, pending: state.pending?.rev === rev ? null : state.pending });
}

export type OrderDecision = { action: 'keep' } | { action: 'adopt'; order: string[] } | { action: 'upload'; order: string[]; rev: number | null };

/**
 * 서버에서 읽은 순서를 이 기기의 순서와 맞추는 규칙.
 * - 못 올린 변경이 있으면 그것이 우선(다시 올린다).
 * - 서버에 값이 있으면 서버가 권위다.
 * - 서버가 비었고 이미 맞춘 적이 있으면 다른 기기에서 비운 것이므로 이 기기도 비운다(되살리지 않는다).
 * - 서버가 비었고 맞춘 적이 없으면 이 기기의 순서를 처음으로 올린다.
 */
export function decideOrder(server: string[], local: string[], state: OrderSyncState): OrderDecision {
  if (state.pending) return { action: 'upload', order: state.pending.order, rev: state.pending.rev };
  if (server.length) return JSON.stringify(server) === JSON.stringify(local) ? { action: 'keep' } : { action: 'adopt', order: server };
  if (state.synced) return local.length ? { action: 'adopt', order: [] } : { action: 'keep' };
  return local.length ? { action: 'upload', order: local, rev: null } : { action: 'keep' };
}

/** 토큰이 있는 서버가 알려 준 순서 상태. order가 null이면 미설정, []이면 명시적으로 비운 것(권위). */
export interface ServerOrder { order: string[] | null; token: string | null }
export type TokenDecision =
  | { action: 'keep' }
  | { action: 'adopt'; order: string[]; conflict: boolean }
  | { action: 'upload'; order: string[]; rev: number | null; expected: string | null };

/**
 * 토큰 서버에서 읽은 순서를 이 기기와 맞추는 규칙.
 * - 못 올린 변경은 서버 토큰이 이 기기가 마지막으로 본 것과 같을 때만 올린다(올릴 때 그 토큰을 기대값으로 보낸다).
 *   토큰이 달라졌으면 다른 기기가 먼저 바꾼 것이므로 서버 값을 채택하고 이 변경은 버린다(같은 내용을 다시 올리지 않는다).
 * - 서버가 미설정(null)이고 이 기기에 순서가 있으면 한 번 올린다(기대값 null). 비어 있으면 아무것도 하지 않는다.
 * - 서버에 값이 있으면 서버가 권위다. []도 값이다(다른 기기에서 비운 것이므로 이 기기도 비운다).
 */
export function decideOrderToken(server: ServerOrder, local: string[], state: OrderSyncState): TokenDecision {
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  if (state.pending) {
    const seen = state.token === undefined ? server.token : state.token;
    if (server.token === seen) return { action: 'upload', order: state.pending.order, rev: state.pending.rev, expected: server.token };
    return server.order === null ? { action: 'adopt', order: [], conflict: true } : { action: 'adopt', order: server.order, conflict: true };
  }
  if (server.order === null) return local.length ? { action: 'upload', order: local, rev: null, expected: server.token } : { action: 'keep' };
  return same(server.order, local) ? { action: 'keep' } : { action: 'adopt', order: server.order, conflict: false };
}
