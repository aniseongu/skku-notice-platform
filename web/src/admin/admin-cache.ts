import { get, set, del } from 'idb-keyval';

/* 관리자 화면 운영 탭 숫자·상태 집계의 계정별 기기 캐시(사용자 목록·신고·요청·문의 본문은 저장하지 않는다)(먼저 그리고 새로 받는 stale-while-revalidate).
   키에 계정 ID가 들어가고, 읽은 뒤에도 계정 ID를 다시 맞춰 보며, 로그아웃·계정 전환·계정 삭제 때 지운다. */
const MAX_AGE_MS = 24 * 3600_000;
const key = (userId: string) => `admin-cache:v2:${userId}`;
const legacyKey = (userId: string) => `admin-cache:v1:${userId}`;
/** 집계 호출만 기기에 둔다. 이 이름표로 시작하지 않는 값은 읽지도 쓰지도 않는다. */
const ALLOWED = ['admin_overview|', 'admin_ops_status|', 'admin_ops_timeseries|'];
const allowed = (name: string) => ALLOWED.some((prefix) => name.startsWith(prefix));

interface Entry { at: number; value: unknown }
interface Saved { version: 2; userId: string; entries: Record<string, Entry> }

export class AdminStore {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private gone = false;
  constructor(readonly userId: string, private entries: Map<string, Entry>) {}
  read<T>(name: string): { at: number; value: T } | undefined {
    if (!allowed(name)) return undefined;
    const entry = this.entries.get(name);
    return entry && Date.now() - entry.at < MAX_AGE_MS ? entry as { at: number; value: T } : undefined;
  }
  /** 새로 받은 값만 넣는다. 디스크에는 0.5초 모아 한 번 쓴다. */
  write(name: string, value: unknown) {
    if (this.gone || !allowed(name)) return;
    this.entries.set(name, { at: Date.now(), value });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const saved: Saved = { version: 2, userId: this.userId, entries: Object.fromEntries(this.entries) };
      void set(key(this.userId), saved).catch(() => undefined);
    }, 500);
  }
  drop() { this.gone = true; if (this.timer) clearTimeout(this.timer); this.entries.clear(); }
}

const stores = new Map<string, Promise<AdminStore>>();
const ready = new Map<string, AdminStore>();

/** 같은 계정이면 한 번만 읽는다. 설정 홈에서 미리 불러 두면 관리자 화면이 바로 그린다. */
export function openAdminStore(userId: string): Promise<AdminStore> {
  let pending = stores.get(userId);
  if (!pending) {
    pending = (async () => {
      let entries = new Map<string, Entry>();
      void del(legacyKey(userId)).catch(() => undefined);   // 옛 캐시 키는 지운다
      try {
        const saved = await get(key(userId)) as Saved | undefined;
        if (saved && saved.version === 2 && saved.userId === userId && saved.entries && typeof saved.entries === 'object') entries = new Map(Object.entries(saved.entries).filter(([name]) => allowed(name)));
      } catch { /* IndexedDB is optional. */ }
      const store = new AdminStore(userId, entries);
      ready.set(userId, store);
      return store;
    })();
    stores.set(userId, pending);
  }
  return pending;
}
export const peekAdminStore = (userId: string): AdminStore | undefined => ready.get(userId);

export async function clearAdminCache(userId: string): Promise<void> {
  ready.get(userId)?.drop();
  ready.delete(userId); stores.delete(userId);
  try { await del(key(userId)); await del(legacyKey(userId)); } catch { /* IndexedDB is optional. */ }
}
