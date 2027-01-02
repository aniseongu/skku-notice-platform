import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { dedupeFetch } from './dedupe-fetch';
import { restriction, sessionKey, storedSessionUserId } from './service-restriction';
import { retryUnauthorized } from './retry-unauthorized';

// Vite 환경 변수는 브라우저에 공개된다. secret/service-role 키는 허용하지 않는다.
export function createAuthClient(url: string | undefined, key: string | undefined): SupabaseClient | null {
  if (!url || !key || !key.startsWith('sb_publishable_')) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) return null;
    const send = retryUnauthorized(dedupeFetch((input, init) => fetch(input, init)), {
      current: async () => (await client.auth.getSession()).data.session?.access_token ?? null,
      refresh: async () => (await client.auth.refreshSession()).data.session?.access_token ?? null,
    });
    const client: SupabaseClient = createClient(url, key, { auth: { flowType: 'pkce', storageKey: sessionKey(url) }, global: { fetch: restriction.wrap(send) } });
    return client;
  } catch { return null; }
}

export const authClient = createAuthClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY);

// 요청 제한이 풀릴 때 만료된 토큰을 한 번 갱신해 둔다(대기 중이던 쓰기가 계정 확인에서 막히지 않게).
// 기록이 남아 있는데 세션을 못 얻으면(갱신이 또 막힘) 익명 요청이 나가지 않게 실패로 알린다.
if (authClient) restriction.onResume(async () => {
  const { data } = await authClient.auth.getSession();
  if (!data.session && storedSessionUserId()) throw new Error('session refresh pending');
});
