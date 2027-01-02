const CANVAS_URL = 'https://canvas.skku.edu/api/v1/users/self';
const DIRECT_TIMEOUT = 8000;
const TOTAL_TIMEOUT = 19500;
type Verdict = 'valid' | 'invalid' | 'unavailable';
type Gateway = { url: string; region: string; key: string; secret: string; sessionToken?: string };
type Env = (name: string) => string | undefined;

function gatewaySettings(env: Env): Gateway | null {
  const url = env('SCHOOL_GATEWAY_URL')?.trim();
  const key = env('AWS_ACCESS_KEY_ID')?.trim();
  const secret = env('AWS_SECRET_ACCESS_KEY')?.trim();
  // Python _settings와 같이 Lambda Function URL의 루트만 호출한다.
  const match = url?.match(/^https:\/\/([a-z0-9]+\.lambda-url\.([a-z0-9-]+)\.on\.aws)(?:[/?#]|$)/);
  if (!match || !key || !secret) return null;
  return { url: `https://${match[1]}/`, region: match[2], key, secret, sessionToken: env('AWS_SESSION_TOKEN') || undefined };
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (value: string) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
async function hmac(key: BufferSource, value: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', imported, encoder.encode(value));
}

// school_gateway.py의 _invoke/sign과 동일한 POST /, 쿼리 없는 SigV4 서명.
export async function signGateway(gateway: Gateway, body: string, now = new Date()): Promise<Record<string, string>> {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const day = stamp.slice(0, 8);
  const sent: Record<string, string> = {
    'content-type': 'application/json',
    'accept-encoding': 'identity',
    'x-amz-content-sha256': await sha256(body),
    'x-amz-date': stamp,
  };
  if (gateway.sessionToken) sent['x-amz-security-token'] = gateway.sessionToken;
  const signed: Record<string, string> = { ...sent, host: new URL(gateway.url).host };
  const names = Object.keys(signed).sort();
  const canonical = ['POST', '/', '', names.map(name => `${name}:${signed[name].trim()}\n`).join(''),
    names.join(';'), sent['x-amz-content-sha256']].join('\n');
  const scope = `${day}/${gateway.region}/lambda/aws4_request`;
  const input = ['AWS4-HMAC-SHA256', stamp, scope, await sha256(canonical)].join('\n');
  let key: BufferSource = encoder.encode(`AWS4${gateway.secret}`);
  for (const part of [day, gateway.region, 'lambda', 'aws4_request']) key = await hmac(key, part);
  const signature = hex(await hmac(key, input));
  sent.authorization = `AWS4-HMAC-SHA256 Credential=${gateway.key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return sent;
}

function verdict(status: number): Verdict {
  if (status >= 200 && status < 300) return 'valid';
  return [400, 401, 403].includes(status) ? 'invalid' : 'unavailable';
}

function onlyGateway(env: Env): boolean {
  // 이 변수를 읽을 권한이 없는 환경(설정하지 않은 곳)은 직접 연결부터 한다.
  try { return env('SKKU_SCHOOL_GATEWAY_ONLY') === '1' && gatewaySettings(env) !== null; } catch { return false; }
}

export async function verifyCanvasToken(token: string, env: Env, request: typeof fetch = fetch): Promise<Verdict> {
  const deadline = performance.now() + TOTAL_TIMEOUT;
  // 수집 워커와 같은 설정. 학교가 해외 접속을 막으므로 해외 서버에서는 직접 연결을 기다리지 않고 서울 창구로 바로 간다.
  const gatewayOnly = onlyGateway(env);
  if (!gatewayOnly) try {
    const response = await request(CANVAS_URL, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(DIRECT_TIMEOUT), redirect: 'error',
    });
    return verdict(response.status);
  } catch { /* 직접 연결 실패 또는 시간 초과 시에만 창구를 확인한다. */ }

  try {
    const gateway = gatewaySettings(env);
    if (!gateway) return 'unavailable';
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return 'unavailable';
    const signal = AbortSignal.timeout(remaining);
    const body = JSON.stringify({ method: 'GET', url: CANVAS_URL, headers: { Authorization: `Bearer ${token}` } });
    const headers = await signGateway(gateway, body);
    signal.throwIfAborted();
    const response = await request(gateway.url, { method: 'POST', headers, body, signal, redirect: 'error' });
    if (response.status !== 200) return 'unavailable';
    const data = await response.json();
    // 구형 창구는 Canvas Authorization을 버리므로 그 401은 믿지 않는다.
    if (!data || 'error' in data || data.canvas !== 1 || !Number.isInteger(data.status)
      || !Array.isArray(data.headers) || typeof data.body !== 'string') return 'unavailable';
    return verdict(data.status);
  } catch { return 'unavailable'; }
}
