// 저장된 access token이 만료 전인데도 서버가 401로 거절할 때가 있다(서버를 옮겨 서명 키가 바뀐 경우). supabase-js는 만료 시각만 보고
// 갱신하므로 그대로 두면 만료될 때까지(최대 1시간) 모든 요청이 실패한다. 한 번 갱신하고 그 요청만 한 번 다시 보낸다.
// 401은 서버가 실행 전에 거절한 것이라 쓰기 요청을 다시 보내도 두 번 반영되지 않는다.
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface SessionTokens {
  /** 지금 로그인 기록의 access token(없으면 null). */
  current(): Promise<string | null>;
  /** refresh token으로 새 access token을 받는다(실패하면 null). */
  refresh(): Promise<string | null>;
}

const subjectOf = (token: string): string | null => {
  try {
    const sub = (JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub ? sub : null;
  } catch { return null; }
};

const isDataUrl = (input: RequestInfo | URL): boolean => {
  try { return /^\/(rest|functions)\/v1\//.test(new URL(input instanceof Request ? input.url : String(input)).pathname); } catch { return false; }
};

export function retryUnauthorized(base: FetchLike, tokens: SessionTokens): FetchLike {
  let pending: Promise<string | null> | null = null;
  let rejected: string | null = null;   // 새로 받았는데도 거절된 토큰. 이것으로는 다시 갱신하지 않는다
  // 동시에 돌아온 401은 갱신 하나를 같이 기다린다. 늦게 돌아온 401은 이미 바뀐 토큰을 그대로 쓴다.
  const renew = (failed: string): Promise<string | null> => pending ??= (async () => {
    const now = await tokens.current();
    return !now || now !== failed ? now : tokens.refresh();
  })().catch(() => null).finally(() => { pending = null; });
  return async (input, init) => {
    const response = await base(input, init);
    if (response.status !== 401 || input instanceof Request || !isDataUrl(input)) return response;
    // 공개 키(비로그인)처럼 사용자가 없는 요청은 갱신할 것이 없다.
    const failed = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /i, '') ?? '';
    const subject = subjectOf(failed);
    if (!subject || failed === rejected) return response;
    const next = await renew(failed);
    // 그사이 로그아웃했거나 계정이 바뀌었으면 다른 사람의 토큰으로 다시 보내지 않는다.
    if (!next || next === failed || subjectOf(next) !== subject || init?.signal?.aborted) return response;
    // 갱신을 기다리는 사이 다른 계정으로 바뀌었을 수 있어, 보내기 직전의 로그인 기록을 한 번 더 본다.
    if (subjectOf(await tokens.current().catch(() => null) ?? '') !== subject || init?.signal?.aborted) return response;
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${next}`);
    const retried = await base(input, { ...init, headers });
    if (retried.status === 401) rejected = next;
    return retried;
  };
}
