import { fetchNotice, isNoticeId } from './share-meta.ts';
import { cacheFor, parseFeed, publicCache, renderPublicContent, rpc, type FeedEntry, type PublicEnv, type CacheContext } from './seo.ts';

interface Env extends PublicEnv { ASSETS: { fetch(req: Request): Promise<Response> } }
type Context = CacheContext & { env: Env };

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export async function onRequestGet(context: Context): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  // The underlying index.html's validators describe the JS bundle, not the changing notice.
  // Always build from a complete document, regardless of a crawler's conditional/range headers.
  const assetRequest = new Request(request);
  for (const header of ['if-none-match', 'if-modified-since', 'range', 'if-range']) assetRequest.headers.delete(header);
  const original = await env.ASSETS.fetch(assetRequest);
  if (!original.ok || !original.headers.get('content-type')?.includes('text/html')) return original;
  const id = url.searchParams.get('notice');
  const isPrivate = [...url.searchParams.keys()].some(k => /^(view|section|code|access_token|refresh_token|error|error_description)$/.test(k)) || url.searchParams.get('tab') === 'saved';
  if (isPrivate || url.searchParams.get('push') === '1') {
    const headers = new Headers(original.headers);
    headers.set('x-robots-tag', 'noindex, follow'); headers.set('cache-control', 'private, no-store');
    return new Response(original.body, { status: original.status, headers });
  }
  const respond = async (): Promise<Response> => {
    const headers = new Headers(original.headers);
    headers.delete('content-length'); headers.delete('content-encoding'); headers.delete('etag'); headers.delete('last-modified'); headers.delete('set-cookie');
    headers.set('x-robots-tag', cacheFor(request));
    headers.set('cache-control', 'public, max-age=300');
    try {
      if (!url.searchParams.has('notice')) {
        // 최근 공지 링크는 덤이다. 못 가져와도 첫 화면은 열고, 링크 없는 응답은 캐시에 남기지 않는다.
        let recent: FeedEntry[] = [];
        try { recent = parseFeed(await rpc(env, 'get_public_notice_feed', {}, 1500)); } catch { headers.set('cache-control', 'no-store'); }
        return new Response(renderPublicContent(await original.clone().text(), undefined, undefined, recent), { headers });
      }
      if (!isNoticeId(id)) { headers.set('x-robots-tag', 'noindex'); headers.set('cache-control', 'no-store'); return new Response(original.body, { status: 404, headers }); }
      // Development without a configured public backend keeps the existing app flow.
      if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) return original;
      // 다른 최근 공지 링크는 덤이다. 공지 조회와 병렬로 받고 0.5초만 기다린다. 못 받으면 링크만 빼고 짧게(30초)만 캐시해 장애 때 DB 호출이 두 배가 되지 않게 한다.
      let feedFailed = false;
      const feed = withTimeout(rpc(env, 'get_public_notice_feed', {}, 500).then(parseFeed), 500).catch((): FeedEntry[] => { feedFailed = true; return []; });
      const [notice, recent] = await Promise.all([fetchNotice(id, env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY), feed]);
      if (!notice) { headers.set('x-robots-tag', 'noindex'); headers.set('cache-control', 'no-store'); return new Response(original.body, { status: 404, headers }); }
      if (feedFailed) headers.set('cache-control', 'public, max-age=30');
      return new Response(renderPublicContent(await original.clone().text(), notice, id, recent), { headers });
    } catch {
      headers.set('cache-control', 'no-store'); headers.set('retry-after', '60'); headers.set('x-robots-tag', 'noindex');
      return new Response(original.body, { status: 503, headers });
    }
  };
  // Only public responses enter this cache. Tracking values are dropped from the normalized key.
  const keyUrl = new URL(`${url.origin}/`);
  if (isNoticeId(id)) keyUrl.searchParams.set('notice', id);
  keyUrl.searchParams.set('__public_html', `head-safe-1:${original.headers.get('etag') ?? 'seo-20261127'}`);
  if (url.searchParams.has('notice') && !isNoticeId(id)) return respond();
  return publicCache(context, keyUrl.href, respond);
}

export async function onRequestHead(context: Context): Promise<Response> {
  // ASSETS has no body for HEAD. Render/cache a GET representation, then omit its body.
  const response = await onRequestGet({ ...context, request: new Request(context.request, { method: 'GET' }) });
  return new Response(null, { status: response.status, headers: response.headers });
}
