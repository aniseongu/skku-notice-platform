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
  /** 요청 함수를 감싼다. */
  wrap(base: FetchLike): FetchLike;
}

const isAuthUrl = (input: RequestInfo | URL): boolean => {
  try { return new URL(input instanceof Request ? input.url : String(input), 'https://x.invalid').pathname.startsWith('/auth/v1/'); } catch { return false; }
};

const isRestUrl = (input: RequestInfo | URL): boolean => {
  try { return new URL(input instanceof Request ? input.url : String(input), 'https://x.invalid').pathname.startsWith('/rest/v1/'); } catch { return false; }
};

export function createRestriction(now: () => number = Date.now): Restriction {
  let until = 0, level = 0, probeUntil = 0, resumeHook: (() => Promise<unknown>) | null = null, resuming: Promise<void> | null = null;
  const duration = () => Math.min(RESTRICT_FIRST_MS * 2 ** level, RESTRICT_MAX_MS);
  const self: Restriction = {
    active: () => now() < until && now() >= probeUntil,
    remainingMs: () => Math.max(0, until - now()),
    hit() {
      // 같은 쉬는 시간 안에 한꺼번에 돌아온 여러 402는 한 번으로 센다.
      resuming = null;
      if (now() < until && now() >= probeUntil) return;
      // 직접 새로고침의 시험 요청이 또 402면 같은 길이로 다시 쉰다(연타해도 단계가 오르지 않는다).
      const probing = now() < until && now() < probeUntil;
      if (until !== 0 && !probing) level = Math.min(level + 1, 10);
      until = now() + duration(); probeUntil = 0;
    },
    onResume(fn) { resumeHook = fn; },
    probe() { if (now() < until) probeUntil = now() + PROBE_WINDOW_MS; },
    clear() { until = 0; level = 0; probeUntil = 0; resuming = null; },
    wrap(base) {
      return async (input, init) => {
        const auth = isAuthUrl(input);
        if (self.active()) {
          if (auth) throw new TypeError('Failed to fetch');   // 재시도 가능한 오류로 보이게(세션을 지우지 않는다)
          return new Response(JSON.stringify({ message: 'Service restricted', code: '402' }), { status: 402, headers: { 'content-type': 'application/json', 'x-client-restricted': '1' } });
        }
        if (!auth && resumeHook && until !== 0) {
          const hook = resumeHook;
          resuming ??= Promise.resolve().then(hook).then(() => undefined, () => undefined);
          await resuming;
        }
        const response = await base(input, init);
        if (response.status === 402) {
          self.hit();
          if (auth) throw new TypeError('Failed to fetch');
        } else if (until !== 0 && response.ok && isRestUrl(input) && (now() >= until || now() < probeUntil)) self.clear();   // 쉬는 시간이 끝났거나 시험 요청이 통과했다
        return response;
      };
    },
  };
  return self;
}

/** 이 페이지 세션 전체가 같이 쓰는 하나. */
export const restriction = createRestriction();
export const isRestricted = (): boolean => restriction.active();

/** supabase-js 오류나 Response에서 402인지 본다. */
export function isRestrictedError(error: unknown): boolean {
  const e = error as { status?: unknown; code?: unknown; context?: { status?: unknown } } | null;
  return !!e && (e.status === 402 || e.code === '402' || e.context?.status === 402);
}

/** 네트워크 실패·재시도 가능한 로그인 오류(요청 제한 중 로그아웃 등). */
export function isRetryableAuthError(error: unknown): boolean {
  return error instanceof TypeError || (error as { name?: string } | null)?.name === 'AuthRetryableFetchError';
}
