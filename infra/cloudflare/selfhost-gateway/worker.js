// Supabase가 막힌 동안만 쓰는 창구. 포트를 열지 않은 OCI 서버(127.0.0.1:8000)에 Workers VPC로 잇는다.
// 서버 권한 키(sb_secret_)는 여기서 거절한다. 워커는 서버 안에서 직접 부르므로 밖에서 쓸 일이 없다.
const ALLOWED = [/^\/auth\/v1\/(?:authorize|callback|token|user|logout|health|settings)$/, /^\/rest\/v1\/[A-Za-z0-9_]+$/, /^\/rest\/v1\/rpc\/[A-Za-z0-9_]+$/, /^\/functions\/v1\/byok$/];
// storage는 object/* 만(bucket·upload/resumable·s3는 닫는다). 서명 주소 받기만 <img>·링크가 키 없이 연다.
const OBJECT = '/storage/v1/object/';
const SIGNED = /^\/storage\/v1\/object\/sign\/[^/]+\/./;
// 빈 칸(//)과, 풀었을 때 구분자·점 칸·제어 문자가 되는 인코딩은 받지 않는다. 그 밖의 %인코딩은 파일 이름에 쓰인다.
const objectPath = (path) => path.startsWith(OBJECT) && path.slice(OBJECT.length).split('/').every((part) => {
  let name;
  try { name = decodeURIComponent(part); } catch { return false; }
  return name !== '' && name !== '.' && name !== '..' && !/[/\\\x00-\x1f\x7f]/.test(name);
});
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']);
const PUBLIC_KEY = /^sb_publishable_[A-Za-z0-9_-]+$/;
const LOGIN = /^Bearer (?:sb_publishable_[A-Za-z0-9_-]+|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const PREFLIGHT = {
  'access-control-allow-origin': '*', 'access-control-max-age': '3600', 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, HEAD, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, prefer, range, range-unit, accept-profile, content-profile, x-client-info, x-supabase-api-version, x-retry-count, x-upsert, x-metadata, cache-control',
};
const say = (status, message) => new Response(JSON.stringify({ message }), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'cache-control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.OPEN !== '1') return say(503, 'closed');
    const storage = objectPath(url.pathname);
    if (!storage && !ALLOWED.some((path) => path.test(url.pathname))) return say(404, 'not found');
    if (!METHODS.has(request.method)) return say(405, 'method not allowed');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: PREFLIGHT });
    // 허용하는 모양만 통과시킨다: 공개 키와 로그인 토큰(JWT). 서버 권한 키는 어떤 모양으로 와도 여기에 맞지 않는다.
    const apikey = request.headers.get('apikey'), bearer = request.headers.get('authorization');
    const browserPath = /^\/auth\/v1\/(?:authorize|callback)$/.test(url.pathname);
    const signed = storage && (request.method === 'GET' || request.method === 'HEAD') && SIGNED.test(url.pathname) && url.searchParams.has('token');
    const keyOk = browserPath ? apikey === null && bearer === null : (signed && apikey === null) || PUBLIC_KEY.test(apikey ?? '');
    if (!keyOk) return say(401, 'Invalid API key');
    if (bearer !== null && !LOGIN.test(bearer)) return say(401, 'Invalid API key');
    if (request.body) {
      // 길이를 밝히지 않은 본문은 크기를 미리 알 수 없어 받지 않는다(브라우저의 fetch는 항상 밝힌다).
      const length = request.headers.get('content-length') ?? '';
      if (!/^\d{1,10}$/.test(length)) return say(411, 'length required');
      if (Number(length) > (storage ? 11_000_000 : 2_000_000)) return say(413, 'too large');
    }
    const ip = request.headers.get('cf-connecting-ip') ?? 'none';
    const limit = url.pathname.startsWith('/auth/') || url.pathname.startsWith('/functions/') ? env.AUTH_LIMIT : env.DATA_LIMIT;
    if (!(await limit.limit({ key: ip })).success) return say(429, 'too many requests');
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) if (/^(?:cf-|x-forwarded-|x-real-ip|forwarded|cookie$)/i.test(name)) headers.delete(name);
    headers.set('x-forwarded-for', request.headers.get('cf-connecting-ip') ?? '');
    try {
      const response = await env.ORIGIN.fetch(`http://127.0.0.1:8000${url.pathname}${url.search}`, { method: request.method, headers, body: request.body, redirect: 'manual' });
      const out = new Response(response.body, response);
      out.headers.set('cache-control', 'no-store'); out.headers.set('x-content-type-options', 'nosniff');
      // 올린 파일이 창구 주소의 문서로 실행되지 않게 한다. PDF 보기는 sandbox에서 막히므로 뺀다.
      if (storage && !/^application\/pdf\b/i.test(out.headers.get('content-type') ?? '')) out.headers.set('content-security-policy', 'sandbox');
      return out;
    } catch { return say(503, 'unavailable'); }
  },
};
