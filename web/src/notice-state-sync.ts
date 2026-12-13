import type { SupabaseClient } from '@supabase/supabase-js';
import { mergeReadStates, type ReadState } from './read-notices.ts';
import type { Notice } from './data';
import { snapshot, type SavedNotice } from './saved-notices.ts';
import { localKeyFor } from './local-scope.ts';
import { PAGE_ROWS, readAllRows } from './paged-rows.ts';

const CHUNK = 10;

/** savedComplete가 false이면 저장 조회가 끝까지 읽히지 않은 것이라 "서버에 없음"을 근거로 지우지 않는다. */
export interface RemoteNoticeStates {
  savedIds: Set<string>; read: ReadState; savedComplete?: boolean;
  /** Versioned rows include explicit unread (read_at NULL), represented by absence from read.entries. */
  readVersions?: ReadonlyMap<string, number>;
  readComplete?: boolean;
}

const MAX_SAVED_ROWS = PAGE_ROWS * 20;

export async function loadNoticeStates(client: SupabaseClient, userId: string): Promise<RemoteNoticeStates> {
  // Read tombstones must not fall off a recent-read limit. Read all pages, with a unique stable order.
  const [readRes, savedRes] = await Promise.all([
    loadReadRows(client, userId),
    readAllRows<{ notice_id: unknown }>((from, to) => client.from('user_notice_states').select('notice_id').eq('user_id', userId).eq('is_saved', true)
      .order('notice_id', { ascending: true }).range(from, to)),
  ]);
  if (readRes.error) throw readRes.error;
  if (savedRes.error) throw savedRes.error;
  const savedIds = new Set<string>();
  for (const row of savedRes.data) if (typeof row.notice_id === 'string') savedIds.add(row.notice_id);
  const read: ReadState = { v: 2, entries: Object.create(null) as Record<string, number> };
  const readVersions = new Map<string, number>();
  for (const row of readRes.data ?? []) {
    if (typeof row.notice_id !== 'string') continue;
    const stamp = typeof row.read_at === 'string' ? Date.parse(row.read_at) : NaN;
    if (Number.isFinite(stamp) && stamp > 0) read.entries[row.notice_id] = stamp;
    const version = Number(row.read_rev);
    if (Number.isSafeInteger(version) && version > 0) readVersions.set(row.notice_id, version);
  }
  return { savedIds, read, readVersions, readComplete: readRes.data.length < MAX_SAVED_ROWS, savedComplete: savedRes.data.length < MAX_SAVED_ROWS };
}

interface ReadRow { notice_id: unknown; read_at: unknown; read_rev?: unknown }
async function loadReadRows(client: SupabaseClient, userId: string) {
  const result = await readAllRows<ReadRow>((from, to) => client.from('user_notice_states')
    .select('notice_id,read_at,read_rev').eq('user_id', userId).or('read_at.not.is.null,read_rev.not.is.null')
    .order('notice_id', { ascending: true }).range(from, to));
  // Rolling deployment: only a missing version column permits legacy fallback; network/RLS errors do not.
  const error = result.error as { code?: string; message?: string } | null;
  if (error?.code === '42703' && error.message?.includes('read_rev')) {
    return readAllRows<ReadRow>((from, to) => client.from('user_notice_states').select('notice_id,read_at')
      .eq('user_id', userId).not('read_at', 'is', null).order('notice_id', { ascending: true }).range(from, to));
  }
  return result;
}

/**
 * 이 기기에만 있는 저장 id 중 서버에 is_saved=false 행이 있는 것(다른 기기에서 해제한 것)을 찾는다.
 * 해제해도 서버는 행을 지우지 않고 is_saved=false로 남긴다(set_notice_saved). 확인하지 못한 id는 unchecked로 돌려주고, 그 id는 이번에 올리지도 빼지도 않는다.
 */
export async function loadSavedTombstones(client: SupabaseClient, userId: string, ids: readonly string[]): Promise<{ found: Set<string>; unchecked: Set<string> }> {
  const found = new Set<string>(), unchecked = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      const { data, error } = await client.from('user_notice_states').select('notice_id').eq('user_id', userId).eq('is_saved', false).in('notice_id', chunk);
      if (error) { for (const id of chunk) unchecked.add(id); continue; }   // 실패한 묶음만 확인 못 한 것으로 두고, 성공한 묶음의 결과는 살린다
      for (const row of data ?? []) if (typeof row.notice_id === 'string') found.add(row.notice_id);
    } catch { for (const id of chunk) unchecked.add(id); }
  }
  return { found, unchecked };
}

export interface StatePlan {
  saved: SavedNotice[];
  read: ReadState;
  uploadSaved: { id: string; saved: boolean }[];
  uploadRead: { id: string; read: boolean }[];
  /** 서버와 맞춘 뒤의 저장 id 기준선 후보(서버에 있던 것). 업로드가 성공한 새 저장은 호출하는 쪽이 더한다. */
  nextBaseline: Set<string>;
  nextReadVersions: Map<string, number>;
}

export interface SyncOptions {
  /** 서버로 보내지 못한 저장 변경(id → 저장 여부). 서버 값보다 우선한다. */
  pending?: ReadonlyMap<string, boolean> | null;
  /** 마지막으로 서버와 맞췄을 때 서버에 있던 저장 id. null이면 처음이라 지우지 않는다. */
  baseline?: Set<string> | null;
  /** 이 기기에서 방금 직접 바꾼 id. 기준선 판단에서 제외한다. */
  touched?: ReadonlySet<string>;
  /** 서버에 is_saved=false 행이 있는 id: 다른 기기에서 해제한 표지(tombstone). 기준선이 없어도 이 기기에서 뺀다. 조회가 실패했으면 넘기지 않는다. */
  tombstones?: ReadonlySet<string> | null;
  /** 해제 표지 조회가 확인하지 못한 id(실패한 묶음 포함). 이번에는 올리지도 빼지도 않고 보류한다. */
  unchecked?: ReadonlySet<string> | null;
  readVersions?: ReadonlyMap<string, number>;
  pendingRead?: ReadonlyMap<string, boolean>;
  /** Writes pending/in flight at fetch start, or changed since: never trust that fetch for those ids. */
  protectedRead?: ReadonlySet<string>;
}

const READ_VERSIONS_KEY = 'read-versions';
const READ_QUEUE_KEY = 'read-queue';
export interface ReadQueueEntry { read: boolean; rev: number }
// A full/disabled localStorage must not prevent this tab from uploading a direct read action.
const readQueueFallback = new Map<string, Map<string, ReadQueueEntry>>();

export function loadReadVersions(userId: string): Map<string, number> {
  const versions = new Map<string, number>();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(localKeyFor(userId, READ_VERSIONS_KEY)) ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, rev] of Object.entries(parsed)) if (Number.isSafeInteger(rev) && Number(rev) > 0) versions.set(id, Number(rev));
    }
  } catch { /* unknown baseline */ }
  return versions;
}
export function storeReadVersions(userId: string, versions: ReadonlyMap<string, number>): void {
  try { localStorage.setItem(localKeyFor(userId, READ_VERSIONS_KEY), JSON.stringify(Object.fromEntries(versions))); } catch { /* retry observation next time */ }
}
export function loadReadQueue(userId: string): Map<string, ReadQueueEntry> {
  const fallback = readQueueFallback.get(userId);
  if (fallback) return new Map(fallback);
  const queue = new Map<string, ReadQueueEntry>();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(localKeyFor(userId, READ_QUEUE_KEY)) ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, value] of Object.entries(parsed)) {
        const entry = value as ReadQueueEntry | null;
        if (entry && typeof entry.read === 'boolean' && Number.isSafeInteger(entry.rev) && entry.rev >= 0) queue.set(id, { read: entry.read, rev: entry.rev });
      }
    }
  } catch { /* corrupt queue */ }
  return queue;
}
export function storeReadQueue(userId: string, queue: ReadonlyMap<string, ReadQueueEntry>): void {
  try {
    if (queue.size) localStorage.setItem(localKeyFor(userId, READ_QUEUE_KEY), JSON.stringify(Object.fromEntries(queue)));
    else localStorage.removeItem?.(localKeyFor(userId, READ_QUEUE_KEY));
    readQueueFallback.delete(userId);
  } catch { readQueueFallback.set(userId, new Map(queue)); }
}
/** An older RPC completion may settle only its own revision, in its originating account. */
export function settleReadUpload(userId: string, id: string, rev: number): void {
  const queue = loadReadQueue(userId);
  if (queue.get(id)?.rev === rev) { queue.delete(id); storeReadQueue(userId, queue); }
}

const BASELINE_KEY = 'saved-baseline';
const QUEUE_KEY = 'saved-queue';
export function loadSavedBaseline(userId: string): Set<string> | null {
  try {
    const raw = localStorage.getItem(localKeyFor(userId, BASELINE_KEY));
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((id): id is string => typeof id === 'string')) : null;
  } catch { return null; }
}
export function storeSavedBaseline(userId: string, ids: Iterable<string>): void {
  try { localStorage.setItem(localKeyFor(userId, BASELINE_KEY), JSON.stringify([...ids])); } catch { /* 저장소를 못 써도 다음에 합집합으로 맞춘다 */ }
}
/** 서버에 아직 못 보낸 저장·삭제 변경. rev는 변경마다 늘어나는 번호라 같은 값으로 되돌린 변경도 구분한다. */
export interface QueueEntry { saved: boolean; rev: number }
let lastRev = 0;
export function nextQueueRev(): number { lastRev = Math.max(lastRev + 1, Date.now()); return lastRev; }

export function loadSavedQueue(userId: string): Map<string, QueueEntry> {
  const queue = new Map<string, QueueEntry>();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(localKeyFor(userId, QUEUE_KEY)) ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, value] of Object.entries(parsed)) {
        if (typeof value === 'boolean') queue.set(id, { saved: value, rev: 0 });
        else if (value && typeof value === 'object' && typeof (value as QueueEntry).saved === 'boolean') queue.set(id, { saved: (value as QueueEntry).saved, rev: Number((value as QueueEntry).rev) || 0 });
      }
    }
  } catch { /* 깨진 값은 비어 있는 것으로 본다 */ }
  return queue;
}
export function storeSavedQueue(userId: string, queue: ReadonlyMap<string, QueueEntry>): void {
  try {
    if (!queue.size) localStorage.removeItem?.(localKeyFor(userId, QUEUE_KEY));
    else localStorage.setItem(localKeyFor(userId, QUEUE_KEY), JSON.stringify(Object.fromEntries(queue)));
  } catch { /* 저장소를 못 쓰면 이번 실행 안에서만 보호한다 */ }
}
/** 큐를 계획용 의도 표(id → 저장 여부)로 바꾼다. */
export function queueIntent(queue: ReadonlyMap<string, QueueEntry>): Map<string, boolean> {
  return new Map([...queue].map(([id, entry]) => [id, entry.saved]));
}

/**
 * 서버에 올린 저장 변경의 결과를 요청한 계정의 보관값에 반영한다(현재 계정이 아니라 userId의 키에 쓴다).
 * 큐 항목은 올릴 때의 rev가 그대로일 때만 지워, 그 사이 다시 바꾼 변경(같은 값으로 되돌린 것 포함)은 남긴다.
 * 큐에 없던 올리기(rev 없음)는 큐에 같은 id가 없을 때만 확정한다. 확정된 id를 돌려준다.
 */
export function settleSavedUpload(userId: string, uploaded: readonly { id: string; saved: boolean; rev?: number }[]): Set<string> {
  const settled = new Set<string>();
  const queue = loadSavedQueue(userId);
  for (const { id, rev } of uploaded) {
    const entry = queue.get(id);
    if (!entry) settled.add(id);
    else if (rev !== undefined && entry.rev === rev) { queue.delete(id); settled.add(id); }
  }
  storeSavedQueue(userId, queue);
  const baseline = loadSavedBaseline(userId);
  if (baseline) {
    for (const { id, saved } of uploaded) { if (!settled.has(id)) continue; if (saved) baseline.add(id); else baseline.delete(id); }
    storeSavedBaseline(userId, baseline);
  }
  return settled;
}

/**
 * 서버를 끝까지 읽은 결과가 큐에 적어 둔 의도와 이미 같으면 그 항목을 정리한다(올릴 일이 없는 경우).
 * 조회를 시작하기 전에 찍어 둔 큐(snapshot)와 rev가 같은 항목만 다루어, 조회 중 새로 바뀐 변경은 건드리지 않는다.
 */
export function retireConfirmedQueue(userId: string, snapshot: ReadonlyMap<string, QueueEntry>, remote: RemoteNoticeStates, skip?: ReadonlySet<string>): Set<string> {
  const retired = new Set<string>();
  if (remote.savedComplete === false) return retired;
  const queue = loadSavedQueue(userId);
  for (const [id, entry] of snapshot) {
    if (skip?.has(id)) continue;   // 같은 id로 진행 중인 쓰기가 있으면 서버 값이 아직 옛 것일 수 있어 보류한다
    const now = queue.get(id);
    if (now && now.rev === entry.rev && now.saved === remote.savedIds.has(id)) { queue.delete(id); retired.add(id); }
  }
  if (retired.size) storeSavedQueue(userId, queue);
  return retired;
}

/**
 * 서버와 이 브라우저의 값을 합친다. 서버에만 있는 저장은 현재 목록에서 글 정보를 찾을 수 있을 때만 가져오고,
 * 브라우저에만 있는 명시적 읽음·저장은 서버로 올린다. 기준선(타임스탬프 0)은 사용자 동작이 아니므로 올리지 않는다.
 */
export function planStateSync(remote: RemoteNoticeStates, localSaved: SavedNotice[], localRead: ReadState, notices: readonly Notice[], options: SyncOptions = {}): StatePlan {
  const byId = new Map(notices.map((notice) => [notice.id, notice]));
  const { baseline = null, touched, pending, tombstones, unchecked } = options;
  const complete = remote.savedComplete !== false;
  // 서버에 없는데 마지막 동기화 때 서버에 있던 저장은 다른 기기에서 지운 것이다. 되살리지 않고 이 기기에서도 뺀다.
  // 조회가 끝까지 읽히지 않았으면 "없음"을 믿을 수 없으므로 지우지 않는다. 보내지 못한 이 기기의 변경은 항상 우선한다.
  const gone = (id: string) => complete && !unchecked?.has(id) && !pending?.has(id) && !!baseline && baseline.has(id) && !remote.savedIds.has(id) && !touched?.has(id);
  // 서버에 해제 표지가 있는 저장은 기준선이 없어도(첫 동기화) 다시 올리지 않고 뺀다. 이 기기에서 만졌거나 못 올린 변경이 있으면 그쪽이 우선이다.
  const tombstoned = (id: string) => !!tombstones?.has(id) && !remote.savedIds.has(id) && !pending?.has(id) && !touched?.has(id);
  const kept = localSaved.filter((item) => pending?.get(item.id) !== false && !gone(item.id) && !tombstoned(item.id));
  const saved = [...kept];
  const have = new Set(kept.map((item) => item.id));
  for (const id of remote.savedIds) {
    const notice = byId.get(id);
    if (!have.has(id) && notice && pending?.get(id) !== false) saved.push(snapshot(notice));
  }
  const held = (id: string) => !!unchecked?.has(id) && !pending?.has(id) && !touched?.has(id);
  const uploadSaved = kept.filter((item) => !remote.savedIds.has(item.id) && !held(item.id)).map((item) => ({ id: item.id, saved: true }));
  for (const [id, wanted] of pending ?? []) if (!wanted && remote.savedIds.has(id)) uploadSaved.push({ id, saved: false });
  const nextReadVersions = new Map(options.readVersions);
  const overrides = new Map<string, number | null>();
  const pendingRead = options.pendingRead;
  const protectedRead = options.protectedRead;
  const readComplete = remote.readComplete !== false;
  const versioned = new Set([...nextReadVersions.keys(), ...(remote.readVersions?.keys() ?? [])]);
  if (readComplete) {
    for (const id of new Set([...versioned, ...(protectedRead ?? []), ...(pendingRead?.keys() ?? [])])) {
      const localStamp = localRead.entries[id];
      const version = remote.readVersions?.get(id);
      const pending = pendingRead?.get(id);
      if (pending !== undefined) {
        const stamp = Math.max(1, Math.abs(localStamp ?? remote.read.entries[id] ?? 1));
        overrides.set(id, pending ? stamp : -stamp);
      } else if (protectedRead?.has(id) || version === undefined || version <= (nextReadVersions.get(id) ?? 0)) {
        overrides.set(id, localStamp ?? null);
      } else {
        // An intentional server unread removes even a future-dated local read. No device clock comparison.
        overrides.set(id, remote.read.entries[id] ?? null);
        nextReadVersions.set(id, version);
      }
    }
  }
  const read = readComplete ? mergeReadStates(remote.read, localRead, overrides) : localRead;
  const uploadRead: StatePlan['uploadRead'] = [];
  for (const [id, wanted] of readComplete ? pendingRead ?? [] : []) uploadRead.push({ id, read: wanted });
  for (const [id, stamp] of readComplete ? Object.entries(read.entries) : []) {
    if (versioned.has(id) || pendingRead?.has(id) || protectedRead?.has(id)) continue;
    if (stamp === 0 || localRead.entries[id] !== stamp) continue;
    const remoteStamp = remote.read.entries[id];
    if (stamp > 0 && remoteStamp === undefined) uploadRead.push({ id, read: true });
    else if (stamp < 0 && remoteStamp !== undefined) uploadRead.push({ id, read: false });
  }
  // A complete response can retire expired observations, but keep guards for local and unfinished actions.
  if (readComplete) for (const id of nextReadVersions.keys()) {
    if (!remote.readVersions?.has(id) && !pendingRead?.has(id) && !protectedRead?.has(id) && localRead.entries[id] === undefined) nextReadVersions.delete(id);
  }
  return { saved, read, uploadSaved, uploadRead, nextReadVersions, nextBaseline: new Set(complete ? remote.savedIds : [...(baseline ?? []), ...remote.savedIds]) };
}

// 업로드 RPC는 사용자 ID 없이 현재 세션으로 쓴다. 청크를 보내기 직전마다 계정이 그대로인지 확인하고, 바뀌었으면 중단한다.
export type AccountGuard = () => boolean | Promise<boolean>;

async function inChunks<T>(items: T[], guard: AccountGuard, run: (item: T) => Promise<void>): Promise<boolean> {
  let ok = true;
  for (let i = 0; i < items.length; i += CHUNK) {
    if (!await guard()) throw new Error('계정이 바뀌었어요');
    const results = await Promise.allSettled(items.slice(i, i + CHUNK).map(run));
    if (results.some((result) => result.status === 'rejected')) ok = false;
  }
  return ok;
}

/** 현재 세션의 사용자와 기대한 사용자가 같은지 확인한다. 세션이 없어도 같지 않은 것으로 본다. */
export async function sessionIs(client: SupabaseClient, userId: string): Promise<boolean> {
  const { data } = await client.auth.getSession();
  return data.session?.user.id === userId;
}

/** 새 함수(set_notice_saved_v2)가 없는 서버를 만나면 잠깐(RECHECK_MS) 옛 이름으로 쓰고, 그 뒤에 다시 새 함수를 찾는다(배포 순서와 상관없이 저장이 막히지 않게). */
const RECHECK_MS = 30_000;
let savedRpcV2MissingAt = 0;
const isMissingFunction = (error: { code?: string; message?: string } | null) => !!error && (error.code === 'PGRST202' || /could not find the function/i.test(error.message ?? ''));

/**
 * 저장·해제를 서버에 올린다.
 * - 'user'(사용자가 누른 것, 보내지 못한 변경 큐): v2. 서버가 그대로 따르고 해제 표지를 지운다.
 * - 'sync'(열 때 합쳐서 올리는 것): 저장 올리기는 옛 이름(set_notice_saved)으로 보낸다. 서버가 이미 해제된 공지는 되살리지 않는다.
 *   다른 기기가 방금 해제한 것을 낡은 관측으로 되살리는 경합(2026-12-13 사고의 새 번들판)을 서버가 막는다. 해제 올리기는 v2.
 * 옛 이름은 오래된 번들도 쓰므로 서버는 그쪽을 막아 둔다.
 */
export async function pushSaved(client: SupabaseClient, items: { id: string; saved: boolean }[], guard: AccountGuard, source: 'user' | 'sync' = 'user'): Promise<boolean> {
  return inChunks(items, guard, async ({ id, saved }) => {
    const args = { p_notice_id: id, p_saved: saved };
    const wantV2 = source === 'user' || !saved;
    if (wantV2 && Date.now() - savedRpcV2MissingAt >= RECHECK_MS) {
      const { error } = await client.rpc('set_notice_saved_v2', args);
      if (!isMissingFunction(error)) { if (error) throw error; return; }
      savedRpcV2MissingAt = Date.now();
      // 기다리는 동안 계정이 바뀌었으면 다른 계정에 쓰지 않는다.
      if (!await guard()) throw new Error('계정이 바뀌었어요');
    }
    const { error } = await client.rpc('set_notice_saved', args);
    if (error) throw error;
  });
}

export async function pushRead(client: SupabaseClient, items: { id: string; read: boolean }[], guard: AccountGuard): Promise<boolean> {
  return inChunks(items, guard, async ({ id, read }) => {
    const { error } = await client.rpc('set_notice_read', { p_notice_id: id, p_read: read });
    if (error) throw error;
  });
}
