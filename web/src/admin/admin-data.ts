import type { AuthProvider, DataProvider } from '@refinedev/core';
import type { SupabaseClient } from '@supabase/supabase-js';

/** 관리자 화면의 목록 이름 → DB 함수. 모든 함수는 DB에서 관리자인지 다시 확인한다(admin_require). */
export const LIST_RPC = {
  users: 'admin_list_users',
  reports: 'admin_list_reports',
  board_requests: 'admin_list_board_requests',
  feedback: 'admin_list_feedback',
} as const;
export type AdminResource = keyof typeof LIST_RPC;

/** 화면이 부를 수 있는 단건 함수. 이 목록 밖의 이름은 부르지 않는다. */
export const CUSTOM_RPC = ['admin_overview', 'admin_ops_status', 'admin_ops_timeseries', 'admin_server_recent', 'admin_set_hidden'] as const;
export type AdminCustomRpc = typeof CUSTOM_RPC[number];

export const PAGE_SIZE = 50;

class AdminError extends Error {
  statusCode: number;
  constructor(message: string, statusCode: number) { super(message); this.statusCode = statusCode; }
}

function fail(error: { message?: string; code?: string } | null): never {
  // 42501: 관리자가 아니거나 로그인이 풀렸다. 화면은 이 코드를 보고 로그인 화면으로 돌아간다.
  throw new AdminError(error?.message || 'request failed', error?.code === '42501' ? 403 : 500);
}

export function adminDataProvider(client: SupabaseClient): DataProvider {
  const unsupported = async (): Promise<never> => { throw new AdminError('읽기 전용이에요', 405); };
  return {
    getApiUrl: () => '',
    getList: async ({ resource, pagination, filters }) => {
      const rpc = LIST_RPC[resource as AdminResource];
      if (!rpc) throw new AdminError('unknown resource', 404);
      let args: Record<string, unknown> | undefined;
      if (resource === 'users') {
        const pageSize = Math.min(pagination?.pageSize ?? PAGE_SIZE, 100);
        const page = Math.max(pagination?.currentPage ?? 1, 1);
        const query = filters?.find((filter) => 'field' in filter && filter.field === 'q')?.value;
        args = { p_query: typeof query === 'string' ? query : '', p_limit: pageSize, p_offset: (page - 1) * pageSize };
      }
      const { data, error } = await client.rpc(rpc, args);
      if (error) fail(error);
      const rows = (data ?? []) as Array<Record<string, unknown>>;
      const total = resource === 'users' ? Number(rows[0]?.total ?? 0) : rows.length;
      return { data: rows as never[], total };
    },
    custom: async ({ url, payload }) => {
      if (!(CUSTOM_RPC as readonly string[]).includes(url)) throw new AdminError('unknown rpc', 404);
      const { data, error } = await client.rpc(url, (payload ?? undefined) as Record<string, unknown> | undefined);
      if (error) fail(error);
      return { data: data as never };
    },
    getOne: unsupported,
    create: unsupported,
    update: unsupported,
    deleteOne: unsupported,
  };
}

export type AdminCheck = 'signed-out' | 'not-admin' | 'admin';

/** 로그인 여부와 관리자 여부를 한 번에 확인한다. 관리자가 아니면 화면에 아무 데이터도 부르지 않는다. */
export async function checkAdmin(client: SupabaseClient): Promise<{ state: AdminCheck; email?: string }> {
  const { data: { session } } = await client.auth.getSession();
  if (!session) return { state: 'signed-out' };
  const { data, error } = await client.rpc('is_admin');
  return { state: !error && data === true ? 'admin' : 'not-admin', email: session.user.email ?? undefined };
}

export function adminAuthProvider(client: SupabaseClient): AuthProvider {
  return {
    login: async () => {
      const redirectTo = `${location.origin}${location.pathname}`;
      const { error } = await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo, queryParams: { prompt: 'select_account' } } });
      return error ? { success: false, error: new AdminError('로그인을 시작하지 못했어요', 500) } : { success: true };
    },
    logout: async () => { await client.auth.signOut(); return { success: true }; },
    check: async () => {
      const { state } = await checkAdmin(client);
      return state === 'admin' ? { authenticated: true } : { authenticated: false, logout: state === 'not-admin' };
    },
    onError: async (error: { statusCode?: number }) => (error?.statusCode === 403 ? { logout: true } : {}),
    getIdentity: async () => {
      const { data: { session } } = await client.auth.getSession();
      return session ? { id: session.user.id, email: session.user.email } : null;
    },
  };
}
