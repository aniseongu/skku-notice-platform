import type { SupabaseClient } from '@supabase/supabase-js';

export type MediaUrls = Readonly<Record<string, string>>;
export interface MediaState { status: 'loading' | 'ready' | 'error'; urls: MediaUrls }
const empty = (): MediaUrls => Object.create(null);

/** Per-detail, memory-only state. Every auth boundary invalidates outstanding work synchronously. */
export function watchLoginMedia(client: SupabaseClient, noticeId: string, publish: (state: MediaState) => void): () => void {
  let epoch = 0;
  let owner: string | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = (userId: string, version: number) => !stopped && owner === userId && epoch === version;
  const load = async (userId: string, version: number) => {
    const urls = empty() as Record<string, string>;
    try {
      const result = await client.from('platform_notice_media')
        .select('*').eq('notice_id', noticeId); // bucket 열이 없는 DB에서도 그대로 동작한다
      if (!current(userId, version)) return;
      if (result.error) throw result.error;
      let failed = false;
      for (const row of result.data ?? []) {
        if (!/^[a-f0-9]{32}\.(pdf|hwp|hwpx|docx|xlsx|pptx|zip|png|jpg|jpeg|gif|webp)$/.test(row.storage_path)) continue;
        // Check the actual session immediately before each signing request, too.
        const { data: session } = await client.auth.getSession();
        if (!current(userId, version) || session.session?.user.id !== userId) return;
        try {
          const { data, error } = await client.storage.from(row.bucket === 'club-media' ? 'club-media' : 'login-board-media')
            .createSignedUrl(row.storage_path, 3600, row.kind === 'file' ? { download: row.file_name } : undefined);
          if (!current(userId, version)) return;
          if (error || !data?.signedUrl) { failed = true; continue; }
          const signed = new URL(data.signedUrl);
          if (signed.protocol === 'https:') urls[row.source_url] = signed.href;
          else failed = true;
        } catch {
          if (!current(userId, version)) return;
          failed = true;
        }
      }
      if (!current(userId, version)) return;
      publish({ status: failed ? 'error' : 'ready', urls });
      // Refresh before the one-hour expiry while the same detail remains mounted.
      timer = setTimeout(() => { if (current(userId, version)) void load(userId, version); }, failed ? 30_000 : 55 * 60 * 1000);
    } catch {
      if (current(userId, version)) {
        publish({ status: 'error', urls });
        timer = setTimeout(() => { if (current(userId, version)) void load(userId, version); }, 30_000);
      }
    }
  };
  const change = (userId: string | null) => {
    epoch++;
    owner = userId;
    clearTimeout(timer);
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
  return () => { stopped = true; epoch++; clearTimeout(timer); subscription.unsubscribe(); };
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
