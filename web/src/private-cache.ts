// 본문을 비공개로 바꾸기 전에 기기에 남긴 본문·번역·근거 문장을 지운다. 앱을 열 때 한 번 돈다.
import { createStore, del, get, keys, update } from 'idb-keyval';
import { isPrivateBody, PRIVATE_BODY_SOURCES } from './notice-scope.ts';
import { PREFETCH_KEY } from './notice-prefetch.ts';

export async function purgePrivateCaches(): Promise<void> {
  try {
    const bodies = createStore('skku-notice-body-cache', 'bodies');
    const marks = [...PRIVATE_BODY_SOURCES].map((source) => `:body:${encodeURIComponent(`${source}/`)}`);
    for (const key of await keys<string>(bodies)) {
      if (marks.some((mark) => key.includes(mark))) await del(key, bodies);
    }
    for (const key of await keys<string>()) {
      if (typeof key !== 'string' || !key.startsWith('detail-cache:v1:')) continue;
      const entries = await get<Map<string, Record<string, unknown>>>(key);
      const stale = [...entries ?? []].some(([id, entry]) => isPrivateBody(id) && (entry.translation || entry.graduation));
      if (!stale) continue;
      await update<Map<string, Record<string, unknown>>>(key, (current) => new Map([...current ?? []].map(([id, entry]) => {
        if (!isPrivateBody(id)) return [id, entry];
        const { translation: _translation, graduation: _graduation, ...rest } = entry;
        return [id, rest];
      })));
    }
    const prefetched = await get<{ items?: Record<string, unknown> }>(PREFETCH_KEY);
    if (Object.keys(prefetched?.items ?? {}).some(isPrivateBody)) {
      await update<{ items?: Record<string, unknown> }>(PREFETCH_KEY, (current) => ({
        ...current, items: Object.fromEntries(Object.entries(current?.items ?? {}).filter(([id]) => !isPrivateBody(id))),
      }));
    }
  } catch { /* IndexedDB is optional. 읽는 쪽에서도 비공개 사본은 쓰지 않는다. */ }
}
