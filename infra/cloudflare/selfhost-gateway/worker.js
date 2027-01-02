// Supabase가 막힌 동안만 쓰는 창구. 포트를 열지 않은 OCI 서버(127.0.0.1:8000)에 Workers VPC로 잇는다.
// 서버 권한 키(sb_secret_)는 여기서 거절한다. 워커는 서버 안에서 직접 부르므로 밖에서 쓸 일이 없다.
const ALLOWED = [/^\/auth\/v1\/(?:authorize|callback|token|user|logout|health|settings)$/, /^\/rest\/v1\/[A-Za-z0-9_]+$/, /^\/rest\/v1\/rpc\/[A-Za-z0-9_]+$/, /^\/functions\/v1\/byok$/];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']);
const say = (status, message) => new Response(JSON.stringify({ message }), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'cache-control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.OPEN !== '1') return say(503, 'closed');
    if (!ALLOWED.some((path) => path.test(url.pathname))) return say(404, 'not found');
    if (!METHODS.has(request.method)) return say(405, 'method not allowed');
    const secret = (value) => !!value && /sb_secret_/i.test(value);
    if (secret(request.headers.get('apikey')) || secret(request.headers.get('authorization')) || secret(url.search)) return say(401, 'Invalid API key');
    if (Number(request.headers.get('content-length') ?? 0) > 2_000_000) return say(413, 'too large');
    if (request.method !== 'OPTIONS') {
      const ip = request.headers.get('cf-connecting-ip') ?? 'none';
      const limit = url.pathname.startsWith('/auth/') || url.pathname.startsWith('/functions/') ? env.AUTH_LIMIT : env.DATA_LIMIT;
      if (!(await limit.limit({ key: ip })).success) return say(429, 'too many requests');
    }
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) if (/^(?:cf-|x-forwarded-|x-real-ip|forwarded|cookie$)/i.test(name)) headers.delete(name);
    headers.set('x-forwarded-for', request.headers.get('cf-connecting-ip') ?? '');
    try {
      const response = await env.ORIGIN.fetch(`http://127.0.0.1:8000${url.pathname}${url.search}`, { method: request.method, headers, body: request.body, redirect: 'manual' });
      const out = new Response(response.body, response);
      out.headers.set('cache-control', 'no-store'); out.headers.set('x-content-type-options', 'nosniff');
      return out;
    } catch { return say(503, 'unavailable'); }
  },
};
