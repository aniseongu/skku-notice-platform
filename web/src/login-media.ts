import type { SupabaseClient } from '@supabase/supabase-js';

export type MediaUrls = Readonly<Record<string, string>>;
export interface MediaState { status: 'loading' | 'ready' | 'error'; urls: MediaUrls }
const empty = (): MediaUrls => Object.create(null);

const EXPIRES = 3600;
const MARGIN = 5 * 60 * 1000;
const RETRY = [30_000, 120_000, 600_000];
const NAME = /^[a-f0-9]{32}\.(pdf|hwp|hwpx|docx|xlsx|pptx|zip|png|jpg|jpeg|gif|webp)$/;
// 동아리 사진 이름은 p-로 시작한다. 옛 웹은 위 모양만 받아 이 행을 건너뛴다.
const CLUB_NAME = /^p-[a-f0-9]{32}\.(jpg|webp)$/;

/** 계정별 서명 주소(메모리에만). 같은 계정이 다시 열면 만료 5분 전까지 그대로 쓰고, 로그아웃·계정 전환 때 비운다. */
interface Signed { owner: string | null; urls: Map<string, { url: string; until: number }> }
const caches = new WeakMap<SupabaseClient, Signed>();
function own(cache: Signed, userId: string | null): void {
  if (cache.owner !== userId) cache.urls.clear();
  cache.owner = userId;
}
function signedCache(client: SupabaseClient): Signed {
  let cache = caches.get(client);
  if (!cache) {
    const created: Signed = { owner: null, urls: new Map() };
    caches.set(client, created);
    // 상세가 닫혀 있는 동안의 로그아웃도 놓치지 않는다.
    client.auth.onAuthStateChange((_event, session) => own(created, session?.user.id ?? null));
    cache = created;
  }
  return cache;
}

/** Per-detail state. Every auth boundary invalidates outstanding work synchronously. */
export function watchLoginMedia(client: SupabaseClient, noticeId: string, publish: (state: MediaState) => void): () => void {
  let epoch = 0;
  let owner: string | null = null;
  let started = false;
  let stopped = false;
  let attempts = 0;
  let last: MediaUrls = empty();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown: (() => void) | undefined;
  const cache = signedCache(client);
  const current = (userId: string, version: number) => !stopped && owner === userId && epoch === version;
  const cancel = () => {
    clearTimeout(timer);
    if (shown) document.removeEventListener('visibilitychange', shown);
    shown = undefined;
  };
  // 숨은 탭은 쉬고, 다시 보일 때 이어서 읽는다.
  const later = (ms: number, userId: string, version: number) => {
    timer = setTimeout(() => {
      if (!current(userId, version)) return;
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') { void load(userId, version); return; }
      shown = () => {
        if (document.visibilityState === 'hidden') return;
        cancel();
        if (current(userId, version)) void load(userId, version);
      };
      document.addEventListener('visibilitychange', shown);
    }, ms);
  };
  const retry = (userId: string, version: number) => { if (attempts < RETRY.length) later(RETRY[attempts++], userId, version); };
  const load = async (userId: string, version: number) => {
    const urls = empty() as Record<string, string>;
    try {
      const result = await client.from('platform_notice_media')
        .select('*').eq('notice_id', noticeId); // bucket 열이 없는 DB에서도 그대로 동작한다
      if (!current(userId, version)) return;
      if (result.error) throw result.error;
      let failed = false;
      let until = Date.now() + EXPIRES * 1000;
      for (const row of result.data ?? []) {
        const club = row.bucket === 'club-media';
        if (!(club ? CLUB_NAME : NAME).test(row.storage_path)) continue;
        const bucket = club ? 'club-media' : 'login-board-media';
        const key = `${bucket}/${row.storage_path}/${row.kind === 'file' ? row.file_name : ''}`;
        // Check the actual session immediately before each signing request, too.
        const { data: session } = await client.auth.getSession();
        if (!current(userId, version) || session.session?.user.id !== userId) return;
        own(cache, userId);
        const kept = cache.urls.get(key);
        if (kept && kept.until - Date.now() > MARGIN) {
          urls[row.source_url] = kept.url;
          until = Math.min(until, kept.until);
          continue;
        }
        try {
          const expires = Date.now() + EXPIRES * 1000;
          const { data, error } = await client.storage.from(bucket)
            .createSignedUrl(row.storage_path, EXPIRES, row.kind === 'file' ? { download: row.file_name } : undefined);
          if (!current(userId, version)) return;
          if (error || !data?.signedUrl) { failed = true; continue; }
          const signed = new URL(data.signedUrl);
          if (signed.protocol !== 'https:') { failed = true; continue; }
          urls[row.source_url] = signed.href;
          cache.urls.set(key, { url: signed.href, until: expires });
        } catch {
          if (!current(userId, version)) return;
          failed = true;
        }
      }
      if (!current(userId, version)) return;
      last = urls;
      publish({ status: failed ? 'error' : 'ready', urls });
      if (failed) { retry(userId, version); return; }
      attempts = 0;
      // Refresh before expiry while the same detail remains mounted.
      later(Math.max(RETRY[0], until - MARGIN - Date.now()), userId, version);
    } catch {
      if (current(userId, version)) {
        publish({ status: 'error', urls: last });
        retry(userId, version);
      }
    }
  };
  const change = (userId: string | null) => {
    own(cache, userId);
    // 같은 계정의 탭 복귀·토큰 갱신은 주소를 비우거나 다시 서명하지 않는다.
    if (started && userId === owner) return;
    started = true;
    epoch++;
    owner = userId;
    attempts = 0;
    last = empty();
    cancel();
    publish({ status: userId ? 'loading' : 'ready', urls: empty() });
    const version = epoch;
    // Keep the auth callback free of Supabase calls.
    if (userId) timer = setTimeout(() => { if (current(userId, version)) void load(userId, version); }, 0);
  };
  const { data: { subscription } } = client.auth.onAuthStateChange((_event, session) => {
    if (!stopped) change(session?.user.id ?? null);
  });
  const initialEpoch = epoch;
  void client.auth.getSession().then(({ data }) => {
    if (!stopped && epoch === initialEpoch) change(data.session?.user.id ?? null);
  }).catch(() => { if (!stopped && epoch === initialEpoch) change(null); });
  return () => { stopped = true; epoch++; cancel(); subscription.unsubscribe(); };
}

/**
 * The caller supplies already-sanitized HTML. Parse attributes rather than replacing text.
 * unmapped가 있으면(동아리 글) 매핑 없는 그림은 원본 주소로 요청하지 않는다: 기다리는 동안은 빼고, 끝났으면 안내 글을 둔다.
 */
export function mediaHtml(html: string, urls: MediaUrls, unmapped?: { pending: boolean; className: string; text: string }): string {
  if (!unmapped && !Object.keys(urls).length) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const node of doc.querySelectorAll('img[src],a[href]')) {
    const attr = node.tagName === 'IMG' ? 'src' : 'href';
    const original = node.getAttribute(attr) ?? '';
    if (urls[original]) node.setAttribute(attr, urls[original]);
    else if (unmapped && node.tagName === 'IMG') {
      if (unmapped.pending) { node.remove(); continue; }
      const note = doc.createElement('span');
      note.className = unmapped.className;
      note.textContent = unmapped.text;
      node.replaceWith(note);
    }
  }
  return doc.body.innerHTML;
}
