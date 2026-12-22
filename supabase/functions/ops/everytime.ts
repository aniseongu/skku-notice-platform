// 에브리타임 쿠키 가져오기. etsid와 x-et-device 두 값만 읽고 나머지는 모두 버린다. 값은 오류 메시지·로그에 넣지 않는다.
// 입력 형식: Netscape cookies.txt, JSON 내보내기(확장 프로그램 "Get cookies.txt LOCALLY"), 또는 두 칸.
export interface EverytimeCookies { etsid: string; device: string | null }

const ETSID = 'etsid';
const DEVICE = 'x-et-device';
const VALUE = /^[\x20-\x7e]{1,1024}$/;   // 인쇄 가능한 ASCII만(줄바꿈·제어문자 없음 = 헤더 주입 방지)

export function okValue(value: unknown): value is string {
  return typeof value === 'string' && VALUE.test(value.trim()) && !value.includes(';') && value.trim().length > 0;
}

function everytimeDomain(domain: unknown): boolean {
  if (typeof domain !== 'string') return false;
  const host = domain.trim().toLowerCase().replace(/^\./, '');
  return host === 'everytime.kr' || host.endsWith('.everytime.kr');
}

function collect(entries: Iterable<{ domain: unknown; name: unknown; value: unknown }>): EverytimeCookies | null {
  let etsid: string | null = null, device: string | null = null;
  for (const { domain, name, value } of entries) {
    if (!everytimeDomain(domain) || !okValue(value)) continue;
    if (name === ETSID) etsid = value.trim();
    else if (name === DEVICE) device = value.trim();
  }
  return etsid ? { etsid, device } : null;
}

function fromJson(text: string): EverytimeCookies | null {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  const list = Array.isArray(data) ? data : (data && typeof data === 'object' && Array.isArray((data as { cookies?: unknown }).cookies) ? (data as { cookies: unknown[] }).cookies : null);
  if (!list) return null;
  return collect(list.filter((c): c is Record<string, unknown> => !!c && typeof c === 'object').map((c) => ({ domain: c.domain ?? c.host, name: c.name, value: c.value })));
}

function* netscapeLines(text: string) {
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
    else if (line.startsWith('#')) continue;
    const parts = line.includes('\t') ? line.split('\t') : line.split(/\s+/);
    if (parts.length < 7) continue;
    yield { domain: parts[0], name: parts[5], value: parts.slice(6).join(line.includes('\t') ? '\t' : ' ') };
  }
}

/** 붙여 넣은 글(JSON 또는 cookies.txt)에서 두 쿠키를 꺼낸다. 못 찾으면 null. */
export function parseCookieText(text: string): EverytimeCookies | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) return fromJson(trimmed);
  return collect(netscapeLines(trimmed));
}

export function fromFields(etsid: unknown, device: unknown): EverytimeCookies | null {
  if (!okValue(etsid)) return null;
  if (device !== undefined && device !== null && device !== '' && !okValue(device)) return null;
  return { etsid: etsid.trim(), device: okValue(device) ? device.trim() : null };
}

/** 연결한 브라우저의 User-Agent(300자 이하, 인쇄 가능한 ASCII). 없거나 ASCII가 아니면 null(버림), 그 밖에 형식이 틀리면 false. */
export function cleanUserAgent(value: unknown): string | null | false {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return false;
  if (/[^\x00-\x7f]/.test(value)) return null;   // 한글 등은 버리고 User-Agent 없이 저장한다
  const ua = value.trim();
  return ua.length >= 1 && ua.length <= 300 && /^[\x20-\x7e]+$/.test(ua) ? ua : false;
}

/** 암호화해 저장하는 글. 수집 워커(everytime.py client_from_secret)가 같은 형식을 읽는다. */
export function sessionPayload(cookies: EverytimeCookies, userAgent: string | null): string {
  return JSON.stringify({ etsid: cookies.etsid, ...(cookies.device ? { x_et_device: cookies.device } : {}), ...(userAgent ? { ua: userAgent } : {}) });
}

export function cookieHeader(cookies: EverytimeCookies): string {
  return `${ETSID}=${cookies.etsid}` + (cookies.device ? `; ${DEVICE}=${cookies.device}` : '');
}

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/** 게시판 목록을 한 번만 불러 세션이 살아 있는지 본다. 오류 코드 0·-100·-300·-400, 이동(3xx), 401·403은 invalid. */
export async function validateSession(cookies: EverytimeCookies, userAgent: string | null = null, fetcher: typeof fetch = fetch): Promise<'valid' | 'invalid' | 'unavailable'> {
  try {
    const response = await fetcher('https://api.everytime.kr/find/board/article/list', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': userAgent ?? USER_AGENT, 'Accept-Language': 'ko-KR,ko;q=0.9', Accept: 'application/xml,text/xml;q=0.9,*/*;q=0.8', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Origin: 'https://everytime.kr', Referer: 'https://everytime.kr/', Cookie: cookieHeader(cookies) },
      body: new URLSearchParams({ id: '418760', limit_num: '1', start_num: '0' }).toString(),
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400) || response.status === 401 || response.status === 403) return 'invalid';
    if (!response.ok) return 'unavailable';
    const xml = await response.text();
    if (/<response[^>]*>\s*(0|-100|-300|-400)\s*<\/response>/.test(xml)) return 'invalid';
    return /<article\b/.test(xml) ? 'valid' : 'unavailable';
  } catch { return 'unavailable'; }
}
