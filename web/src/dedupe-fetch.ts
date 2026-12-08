// 같은 순간에 같은 읽기 요청이 여러 번 나가면 하나만 보내고 응답을 나눠 쓴다(SWR·TanStack Query의 in-flight dedupe와 같은 방식).
// 끝난 뒤에는 기억하지 않으므로 오래된 값을 돌려주지 않는다. PostgREST 문서도 요청 수를 줄이는 것을 먼저 권한다.
// 출처: https://docs.postgrest.org/en/v14/references/connection_pool.html
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function dedupeFetch(base: FetchLike): FetchLike {
  const inflight = new Map<string, Promise<Response>>();
  return (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET' || init?.signal || init?.body || input instanceof Request) return base(input, init);
    const headers = [...new Headers(init?.headers).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const key = `${String(input)}\n${JSON.stringify(headers)}`;
    const pending = inflight.get(key);
    if (pending) return pending.then((response) => response.clone());
    const request = base(input, init);
    inflight.set(key, request);
    const forget = () => { if (inflight.get(key) === request) inflight.delete(key); };
    request.then(forget, forget);
    return request.then((response) => response.clone());
  };
}
