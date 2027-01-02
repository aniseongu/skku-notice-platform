// Supabase 무료 요금제 한도(egress)를 넘으면 모든 API 요청이 HTTP 402로 거절될 수 있다(Fair Use 제한).
// 이 모듈은 402를 한 곳에서 알아보고, 제한이 풀릴 때까지의 "쉬는 시간"(latch)을 이 페이지 세션 안에서 모두가 같이 쓰게 한다.
//  - 쉬는 동안은 요청을 네트워크로 보내지 않는다(읽기·쓰기 모두). 읽기는 화면에 있는 값과 기기 캐시를 계속 쓰고,
//    쓰기는 기존 대기 큐(읽음·저장 등)에 남아 쉬는 시간이 끝난 뒤 다음 동기화에서 다시 올라간다.
//  - 쉬는 시간은 15분으로 시작해, 풀린 줄 알고 보낸 요청이 또 402면 30분, 60분으로 늘어난다(최대 60분). 성공하면 처음으로 돌아간다.
//  - 로그인(/auth/v1/) 요청은 402를 응답으로 돌려주지 않고 "네트워크 실패"로 바꾼다. supabase-js는 402를 일반 거절로 보고
//    토큰이 만료된 세션을 지우기 때문이다(재시도 가능한 오류만 세션을 남긴다).
export const RESTRICT_FIRST_MS = 15 * 60_000;
export const RESTRICT_MAX_MS = 60 * 60_000;
export const PROBE_WINDOW_MS = 4_000;

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface Restriction {
  /** 지금 쉬는 중인가. */
  active(): boolean;
  /** 제한이 걸려 있는 상태인가(쉬는 시간이 끝났어도 시험이 통과하기 전까지 true). */
  blocked(): boolean;
  /** 이 페이지 세션에서 402를 실제로 받은 적이 있는가. */
  observed(): boolean;
  /** 쉬는 시간이 끝날 때까지 남은 ms(쉬지 않으면 0). */
  remainingMs(): number;
  /** 402를 봤다고 알린다. 쉬는 시간이 시작되거나 늘어난다. */
  hit(): void;
  /** 사용자가 직접 새로고침했을 때 한 번만 시험해 본다. 짧은 시간 동안 요청을 통과시키고, 또 402면 다시 쉰다. */
  probe(): void;
  /** 402가 아닌 응답을 받았다(제한이 풀렸다). */
  clear(): void;
  /** 쉬는 시간이 끝나거나 시험 요청이 나가기 전에 한 번 부르는 함수(만료된 로그인 토큰을 미리 갱신한다). */
  onResume(fn: () => Promise<unknown>): void;
  /** 계정이 바뀌거나 로그아웃했다. 기다리던 요청이 이전 계정의 인증 머리글로 나가지 않게 버린다. */
  invalidate(): void;
  /** 요청 함수를 감싼다. */
  wrap(base: FetchLike): FetchLike;
}

const isAuthUrl = (input: RequestInfo | URL): boolean => {
  try { return new URL(input instanceof Request ? input.url : String(input), 'https://x.invalid').pathname.startsWith('/auth/v1/'); } catch { return false; }
};

const isRestUrl = (input: RequestInfo | URL): boolean => {
  try { return new URL(input instanceof Request ? input.url : String(input), 'https://x.invalid').pathname.startsWith('/rest/v1/'); } catch { return false; }
};

const isReadRequest = (input: RequestInfo | URL, init?: RequestInit): boolean => {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  return (method === 'GET' || method === 'HEAD') && isRestUrl(input);
};

export const TRIAL_MAX_MS = 15_000;
export const RESUME_RETRY_MS = 30_000;
export const RESUME_TIMEOUT_MS = 10_000;

const PROBE_PATH = '/rest/v1/user_notice_states?select=notice_id&limit=1';   // 내 행만 읽히는 아주 작은 읽기(쓰기만 기다릴 때의 시험 요청)

export function createRestriction(now: () => number = Date.now, trialMaxMs: number = TRIAL_MAX_MS): Restriction {
  let until = 0, level = 0, probeUntil = 0, resumeHook: (() => Promise<unknown>) | null = null, resuming: Promise<boolean> | null = null;
  let trial: number | null = null, trialAt = 0, trialSeq = 0, trialAbort: AbortController | null = null;
  let latchGen = 0, generation = 0, sawHit = false;
  const duration = () => Math.min(RESTRICT_FIRST_MS * 2 ** level, RESTRICT_MAX_MS);
  const lapsed = () => now() >= until || now() < probeUntil;   // 요청을 시험 삼아 내보낼 수 있는 때
  const trialBusy = () => trial !== null && now() - trialAt < trialMaxMs;
  // 만료된 로그인 토큰 갱신. 실패하거나 시간이 지나면 그 결과를 남기지 않아 다음 시험에서 다시 시도한다.
  const startResume = (): Promise<boolean> => {
    if (!resumeHook) return Promise.resolve(true);
    if (!resuming) {
      const hook = resumeHook;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), RESUME_TIMEOUT_MS); (timer as { unref?: () => void }).unref?.(); });
      const mine: Promise<boolean> = resuming = Promise.race([Promise.resolve().then(hook).then(() => true, () => false), timeout]).then((ok) => {
        clearTimeout(timer);
        if (!ok && resuming === mine) resuming = null;
        return ok;
      });
    }
    return resuming;
  };
  const localRestricted = () => new Response(JSON.stringify({ message: 'Service restricted', code: '402' }), { status: 402, headers: { 'content-type': 'application/json', 'x-client-restricted': '1' } });
  const originOf = (input: RequestInfo | URL): string | null => {
    try { return new URL(input instanceof Request ? input.url : String(input)).origin; } catch { return null; }
  };
  const self: Restriction = {
    active: () => now() < until && now() >= probeUntil,
    blocked: () => until !== 0,
    observed: () => sawHit,
    remainingMs: () => Math.max(0, until - now()),
    hit() {
      // 같은 쉬는 시간 안에 한꺼번에 돌아온 여러 402는 한 번으로 센다.
      resuming = null; latchGen += 1; sawHit = true;
      if (now() < until && now() >= probeUntil) return;
      // 직접 새로고침의 시험 요청이 또 402면 같은 길이로 다시 쉰다(연타해도 단계가 오르지 않는다).
      const probing = now() < until && now() < probeUntil;
      if (until !== 0 && !probing) level = Math.min(level + 1, 10);
      until = now() + duration(); probeUntil = 0;
    },
    onResume(fn) { resumeHook = fn; },
    probe() {
      if (now() >= until) return;
      probeUntil = now() + PROBE_WINDOW_MS;
      void startResume();   // 시험 요청이 만들어지기 전에 만료된 로그인 토큰을 먼저 갱신한다
    },
    clear() { until = 0; level = 0; probeUntil = 0; resuming = null; trial = null; latchGen += 1; },
    invalidate() { generation += 1; resuming = null; trial = null; trialAbort?.abort(); trialAbort = null; },
    wrap(base) {
      return async (input, init) => {
        const auth = isAuthUrl(input);
        if (until === 0) {
          // 제한이 없을 때는 아무것도 더하지 않고 그대로 보낸다.
          const response = await base(input, init);
          if (response.status === 402) { self.hit(); if (auth) throw new TypeError('Failed to fetch'); }
          return response;
        }
        if (!lapsed()) {
          if (auth) throw new TypeError('Failed to fetch');   // 재시도 가능한 오류로 보이게(세션을 지우지 않는다)
          return localRestricted();
        }
        if (auth) {
          const response = await base(input, init);
          if (response.status === 402) { self.hit(); throw new TypeError('Failed to fetch'); }
          return response;
        }
        // 쉬는 시간이 끝났거나 직접 새로고침한 뒤에는 시험 요청 하나만 내보낸다. 나머지는 그 결과가 나올 때까지 쉰다.
        // 읽기 요청이면 그 요청이 시험이고, 쓰기만 기다리고 있으면 아주 작은 읽기를 대신 보낸다.
        if (trialBusy()) return localRestricted();
        const read = isReadRequest(input, init);
        const origin = read ? null : originOf(input);
        if (!read && !origin) return localRestricted();
        const mine = trial = ++trialSeq; trialAt = now();
        const gen = generation, beforeResume = latchGen;
        const ready = await startResume();
        if (trial !== mine || gen !== generation) return localRestricted();   // 기다리는 사이 계정이 바뀌었다
        if (!ready) {
          trial = null;
          if (latchGen !== beforeResume) return localRestricted();   // 토큰 갱신이 실제 402를 받았다: 그때 정한 긴 쉬는 시간을 지킨다
          until = now() + RESUME_RETRY_MS; probeUntil = 0;   // 토큰 갱신이 막혔다: 익명으로 나가지 않는다
          return localRestricted();
        }
        const startedGen = latchGen;
        trialAt = now();   // 토큰 갱신에 쓴 시간은 시험 요청의 제한 시간에서 뺀다(취소 타이머와 같은 기준)
        const ctrl = trialAbort = new AbortController();
        const timer = setTimeout(() => { if (trial === mine) { trial = null; ctrl.abort(); } }, trialMaxMs);
        (timer as { unref?: () => void }).unref?.();
        const outer = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (outer) { if (outer.aborted) ctrl.abort(); else outer.addEventListener('abort', () => ctrl.abort(), { once: true }); }
        const settle = (): boolean => {   // 결과를 반영해도 되는가(계정과 제한 상태가 시작 때와 같다)
          clearTimeout(timer);
          if (trialAbort === ctrl) trialAbort = null;
          const fresh = trial === mine && gen === generation && startedGen === latchGen;
          if (trial === mine) trial = null;
          return fresh;
        };
        const send = async (req: RequestInfo | URL, reqInit?: RequestInit): Promise<Response> => {
          try { return await base(req, { ...reqInit, signal: ctrl.signal }); } catch (error) { settle(); throw error; }
        };
        if (!read) {
          const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
          const headers = new Headers();
          const from = new Headers(source);
          for (const name of ['apikey', 'authorization']) { const value = from.get(name); if (value) headers.set(name, value); }
          const probe = await send(`${origin}${PROBE_PATH}`, { method: 'GET', headers });
          const fresh = settle();
          if (probe.status === 402) { if (fresh) self.hit(); return localRestricted(); }
          if (!fresh || !probe.ok) return localRestricted();
          self.clear();   // 제한이 풀렸다: 기다리던 이 쓰기 요청부터 보낸다
          const response = await base(input, init);
          if (response.status === 402) self.hit();
          return response;
        }
        const response = await send(input, init);
        const fresh = settle();
        if (response.status === 402) { if (fresh) self.hit(); }
        else if (fresh && response.ok) self.clear();   // 시험으로 보낸 읽기 요청이 통과했다: 제한이 풀렸다
        return response;
      };
    },
  };
  return self;
}

/** 이 페이지 세션 전체가 같이 쓰는 하나. */
export const restriction = createRestriction();
export const isRestricted = (): boolean => restriction.active();

/** 로그인하러 이 사이트를 떠나기 전에 서비스가 멈춰 있는지 묻는다. 멈춘 동안 그대로 이동하면 Supabase의 영문 오류 글자만 보인다.
 * 답이 늦거나 실패하면 false라 평소처럼 이동한다. */
export async function serviceStopped(url: string | undefined, key: string | undefined, request: FetchLike = (input, init) => fetch(input, init), timeoutMs = 2000): Promise<boolean> {
  if (!url || !key) return false;
  try {
    const response = await request(`${url.replace(/\/$/, '')}/auth/v1/health`, { headers: { apikey: key }, cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    return response.status === 402;
  } catch { return false; }
}
/** 막혀 있던 로그인 서버가 다시 열렸는지. 응답이 없거나 다른 오류면 아직 열리지 않은 것으로 본다. */
export async function serviceReopened(url: string | undefined, key: string | undefined, request: FetchLike = (input, init) => fetch(input, init), timeoutMs = 4000): Promise<boolean> {
  if (!url || !key) return false;
  try {
    return (await request(`${url.replace(/\/$/, '')}/auth/v1/health`, { headers: { apikey: key }, cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })).ok;
  } catch { return false; }
}
/** 이번 이용량 제한이 풀릴 것으로 보는 날(KST). 지나면 날짜를 말하지 않는다. */
const REOPEN_ON = '2027-01-06';
export const reopenText = (today: string): string => today <= REOPEN_ON ? '1월 6일쯤 풀릴 것으로 예상합니다' : '풀리는 날짜는 아직 알 수 없습니다';

export const SERVICE_STOPPED_TEXT = '이용량이 한도를 넘어 서비스가 잠시 중단됐습니다. 며칠 뒤 다시 시도해 주세요';

/** supabase-js 오류나 Response에서 402인지 본다. */
export function isRestrictedError(error: unknown): boolean {
  const e = error as { status?: unknown; code?: unknown; context?: { status?: unknown } } | null;
  return !!e && (e.status === 402 || e.code === '402' || e.context?.status === 402);
}

/** 네트워크 실패·재시도 가능한 로그인 오류(요청 제한 중 로그아웃 등). */
export function isRetryableAuthError(error: unknown): boolean {
  return error instanceof TypeError || (error as { name?: string } | null)?.name === 'AuthRetryableFetchError';
}

/** 로그인 기록을 두는 이름. supabase-js 기본(`sb-<호스트 첫 마디>-auth-token`)과 같되, 임시 창구 주소는 운영 이름을 써서
 * 주소를 바꿔 배포해도 로그인이 유지된다. createClient와 기록을 읽고 지우는 곳이 모두 이 함수를 쓴다. */
export function sessionKey(url: string): string {
  const host = new URL(url).hostname;
  return `sb-${host === 'skku-notice-db.asw3521.workers.dev' ? 'puspyfotjyxyhchbiudi' : host.split('.')[0]}-auth-token`;
}

/** supabase-js가 기기에 남겨 둔 로그인 기록의 사용자. 만료된 토큰을 갱신하지 못해도(요청 제한·오프라인) 재시도 가능한 오류면 기록은 남는다. */
export function storedSessionUserId(url: string | undefined = (import.meta as { env?: { VITE_SUPABASE_URL?: string } }).env?.VITE_SUPABASE_URL): string | null {
  try {
    if (!url) return null;
    const raw = localStorage.getItem(sessionKey(url));
    const id = (JSON.parse(raw ?? 'null') as { user?: { id?: unknown } } | null)?.user?.id;
    return typeof id === 'string' && id ? id : null;
  } catch { return null; }
}

/** 로그아웃·계정 삭제 때 기기에 남은 로그인 기록을 지운다(제한 중 로그아웃은 서버 응답을 못 받아 supabase-js가 기록을 남길 수 있다). */
export function clearStoredSession(url: string | undefined = (import.meta as { env?: { VITE_SUPABASE_URL?: string } }).env?.VITE_SUPABASE_URL): void {
  try { if (url) localStorage.removeItem(sessionKey(url)); } catch { /* 저장소를 못 쓰면 그대로 둔다 */ }
}
