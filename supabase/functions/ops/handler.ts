import { encryptSecret } from './crypto.ts';
import { cleanUserAgent, fromFields, parseCookieText, sessionPayload, type EverytimeCookies } from './everytime.ts';

export const ALLOWED_ORIGINS = ['https://skku-notice-platform.pages.dev', 'http://localhost:5173', 'http://127.0.0.1:5173'];
export const SESSION_AAD = 'everytime-session';
export const RATE_LIMIT = 10;                 // 관리자 한 명당 시간당 횟수
const MAX_BODY_BYTES = 64 * 1024;             // 쿠키 내보내기 전체를 붙여 넣을 수 있게 넉넉히

export interface OpsDeps {
  sessionKey: CryptoKey;
  userFromAuthorization: (authorization: string | null) => Promise<string | null>;
  isAdmin: (userId: string) => Promise<boolean>;
  /** 허용되면 true(기록도 함). */
  rateLimit: (userId: string, action: string, limit: number) => Promise<boolean>;
  validateEverytime: (cookies: EverytimeCookies, userAgent: string | null) => Promise<'valid' | 'invalid' | 'unavailable'>;
  saveSecret: (name: string, ciphertext: string, userId: string) => Promise<void>;
  /** 저장 뒤 워커의 6시간 쉼을 지워 다음 실행이 새 세션을 쓰게 한다. */
  clearBackoff: () => Promise<void>;
  now?: () => Date;
}

function headers(origin: string | null): Headers {
  const h = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' });
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    h.set('Access-Control-Allow-Origin', origin);
    h.set('Access-Control-Allow-Headers', 'authorization, content-type, apikey, x-client-info');
    h.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
  return h;
}
const reply = (status: number, origin: string | null, body: Record<string, unknown> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: headers(origin) });

/** 본문을 상한까지만 읽는다. 상한을 넘으면 null(나머지는 읽지 않고 취소한다). */
async function readCapped(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return new TextDecoder().decode(all);
}

// 쿠키 값과 암호문은 응답·로그에 넣지 않는다. 오류 메시지는 고정 문구만 쓴다.
export async function handle(req: Request, deps: OpsDeps): Promise<Response> {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return reply(204, origin);
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return reply(403, origin, { error: '허용되지 않은 주소예요.' });
  if (req.method !== 'POST') return reply(405, origin, { error: '지원하지 않는 요청이에요.' });
  const userId = await deps.userFromAuthorization(req.headers.get('Authorization')).catch(() => null);
  if (!userId) return reply(401, origin, { error: '로그인이 필요해요.' });
  try {
    if (!(await deps.isAdmin(userId))) return reply(403, origin, { error: '관리자만 쓸 수 있어요.' });
    const text = await readCapped(req, MAX_BODY_BYTES);
    if (text === null) return reply(413, origin, { error: '요청이 너무 커요.' });
    let body: { action?: unknown; text?: unknown; etsid?: unknown; x_et_device?: unknown; userAgent?: unknown };
    try { body = JSON.parse(text); } catch { return reply(400, origin, { error: '요청 형식을 확인해 주세요.' }); }
    if (!body || body.action !== 'everytime_session') return reply(400, origin, { error: '요청 형식을 확인해 주세요.' });
    if (!(await deps.rateLimit(userId, 'everytime_session', RATE_LIMIT))) return reply(429, origin, { error: '잠시 뒤 다시 시도해 주세요. 한 시간에 10번까지 할 수 있어요.' });
    const userAgent = cleanUserAgent(body.userAgent);
    if (userAgent === false) return reply(400, origin, { error: '브라우저 정보 형식을 확인해 주세요.' });
    const cookies = typeof body.text === 'string' ? parseCookieText(body.text) : fromFields(body.etsid, body.x_et_device);
    if (!cookies) return reply(400, origin, { error: '쿠키에서 etsid를 찾지 못했어요. 에브리타임에 로그인한 상태에서 다시 내보내 주세요.' });
    const verdict = await deps.validateEverytime(cookies, userAgent);
    if (verdict === 'invalid') return reply(400, origin, { error: '로그인 정보가 맞지 않아요. 에브리타임에 다시 로그인한 뒤 새로 내보내 주세요.' });
    if (verdict === 'unavailable') return reply(502, origin, { error: '지금은 에브리타임을 확인할 수 없어요. 잠시 뒤 다시 시도해 주세요.' });
    const ciphertext = await encryptSecret(deps.sessionKey, SESSION_AAD, sessionPayload(cookies, userAgent));
    await deps.saveSecret('everytime', ciphertext, userId);
    await deps.clearBackoff();
    return reply(200, origin, { ok: true, checkedAt: (deps.now?.() ?? new Date()).toISOString() });
  } catch {
    return reply(500, origin, { error: '저장하지 못했어요. 잠시 뒤 다시 시도해 주세요.' });
  }
}
