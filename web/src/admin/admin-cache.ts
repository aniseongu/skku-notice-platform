import { cacheKey as key, defaultIo, generationOf, legacyCacheKey as legacyKey, onAdminCleared, type CacheIo } from './admin-cache-clear.ts';

/* 관리자 화면 운영 탭 숫자·상태 집계의 계정별 기기 캐시(사용자 목록·신고·요청·문의 본문은 저장하지 않는다)(먼저 그리고 새로 받는 stale-while-revalidate).
   키에 계정 ID가 들어가고, 읽은 뒤에도 계정 ID를 다시 맞춰 보며, 로그아웃·계정 전환·계정 삭제 때 지운다. */
const MAX_AGE_MS = 24 * 3600_000;
/** 집계 호출만 기기에 둔다. 이 이름표로 시작하지 않는 값은 읽지도 쓰지도 않는다. */
const ALLOWED = ['admin_overview|', 'admin_ops_status|', 'admin_ops_timeseries|', 'admin_ops_more|'];
const allowed = (name: string) => ALLOWED.some((prefix) => name.startsWith(prefix));

interface Entry { at: number; value: unknown; disk?: boolean }
interface Saved { version: 2; userId: string; entries: Record<string, Entry> }

export class AdminStore {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private gone = false;
  readonly userId: string;
  private entries: Map<string, Entry>;
  private io: CacheIo;
  constructor(userId: string, entries: Map<string, Entry>, io: CacheIo = defaultIo) { this.userId = userId; this.entries = entries; this.io = io; }
  /** disk가 true면 기기에서 읽은 값이다(이번 화면에서 아직 새로 받지 않은 값). */
  read<T>(name: string): { at: number; value: T; disk?: boolean } | undefined {
    if (!allowed(name)) return undefined;
    const entry = this.entries.get(name);
    return entry && Date.now() - entry.at < MAX_AGE_MS ? entry as { at: number; value: T; disk?: boolean } : undefined;
  }
  /** 새로 받은 값만 넣는다. 디스크에는 0.5초 모아 한 번 쓴다. */
  write(name: string, value: unknown) {
    if (this.gone || !allowed(name)) return;
    this.entries.set(name, { at: Date.now(), value });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const saved: Saved = { version: 2, userId: this.userId, entries: Object.fromEntries([...this.entries].map(([name, { at, value }]) => [name, { at, value }])) };
      void this.io.set(key(this.userId), saved).catch(() => undefined);
    }, 500);
  }
  drop() { this.gone = true; if (this.timer) clearTimeout(this.timer); this.entries.clear(); }
}

const stores = new Map<string, Promise<AdminStore>>();
const ready = new Map<string, AdminStore>();

/** 같은 계정이면 한 번만 읽는다. 설정 홈에서 미리 불러 두면 관리자 화면이 바로 그린다. */
export function openAdminStore(userId: string, io: CacheIo = defaultIo): Promise<AdminStore> {
  let pending = stores.get(userId);
  if (!pending) {
    const generation = generationOf(userId);
    pending = (async () => {
      let entries = new Map<string, Entry>();
      void io.del(legacyKey(userId)).catch(() => undefined);   // 옛 캐시 키는 지운다
      try {
        const saved = await io.get(key(userId)) as Saved | undefined;
        if (saved && saved.version === 2 && saved.userId === userId && saved.entries && typeof saved.entries === 'object') {
          entries = new Map(Object.entries(saved.entries).filter(([name]) => allowed(name)).map(([name, entry]) => [name, { ...entry, disk: true }]));
        }
      } catch { /* IndexedDB is optional. */ }
      const store = new AdminStore(userId, entries, io);
      // 읽는 동안 지워졌다면(로그아웃·계정 전환) 읽은 값을 등록하지도 쓰지도 않는다.
      if (generationOf(userId) !== generation) { store.drop(); return store; }
      ready.set(userId, store);
      return store;
    })();
    stores.set(userId, pending);
  }
  return pending;
}
export const peekAdminStore = (userId: string): AdminStore | undefined => ready.get(userId);

onAdminCleared((userId) => { ready.get(userId)?.drop(); ready.delete(userId); stores.delete(userId); });
