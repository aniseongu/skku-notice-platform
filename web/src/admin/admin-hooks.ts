import { useCustom, useDataProvider, useList, type BaseRecord, type HttpError } from '@refinedev/core';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect } from 'react';
import type { AdminStore } from './admin-cache';

/** 캐시 저장소. 계정마다 따로이고, 없으면(null) 캐시 없이 동작한다. */
export const StoreContext = createContext<AdminStore | null>(null);

const RECENT = 'admin_server_recent'; // 이 둘은 기기 캐시에 저장하지 않는다(실시간 값, 오류 메시지·스택).

/** 단건 함수 호출. 같은 요청의 마지막 값이 있으면 먼저 보여 주고(오래된 값으로 표시) 바로 새로 받는다. */
export function useAdminCustom<T extends BaseRecord>(url: string, options: { payload?: Record<string, unknown>; refetchInterval?: number; enabled?: boolean; keepPrevious?: boolean; retry?: number } = {}) {
  const store = useContext(StoreContext);
  const name = url === RECENT || url === 'admin_list_client_errors' ? null : `${url}|${JSON.stringify(options.payload ?? {})}`;
  const cached = name && store ? store.read<T>(name) : undefined;
  const result = useCustom<T, HttpError>({
    url, method: 'post', config: options.payload ? { payload: options.payload } : undefined,
    queryOptions: {
      refetchInterval: options.refetchInterval, enabled: options.enabled,
      ...(options.retry !== undefined ? { retry: options.retry } : {}),
      // 기기에서 읽은 값은 아직 새로 받지 않은 것이므로 열 때 항상 한 번 다시 받는다(30초 신선 기준을 건너뜀).
      ...(cached?.disk ? { refetchOnMount: 'always' as const } : {}),
      ...(options.keepPrevious ? { placeholderData: (previous: unknown) => previous as never } : {}),
      ...(cached ? { initialData: { data: cached.value as T }, initialDataUpdatedAt: cached.at } : {}),
    },
  });
  const fetchedAt = result.query.dataUpdatedAt;
  const data = result.query.data?.data;
  useEffect(() => {
    if (name && store && data !== undefined && !result.query.isPlaceholderData && fetchedAt > (cached?.at ?? 0)) store.write(name, data);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 새로 받은 값(fetchedAt)이 바뀔 때만 쓴다.
  }, [fetchedAt, name]);
  return result;
}

/** 목록 호출. 이름·이메일·신고·문의 본문이 들어 있어 기기에 저장하지 않는다(탭을 오갈 때의 메모리 캐시만 쓴다). */
export function useAdminList<T extends BaseRecord>(resource: string, options: { page?: number; pageSize?: number; query?: string; paged?: boolean }) {
  const page = options.page ?? 1;
  return useList<T, HttpError>({
    resource,
    pagination: options.paged ? { currentPage: page, pageSize: options.pageSize, mode: 'server' } : { mode: 'off' },
    filters: options.paged ? [{ field: 'q', operator: 'eq', value: options.query ?? '' }] : undefined,
  });
}

export type UsersOnly = 'all' | 'dormant' | 'sanctioned';
/** 사용자 목록 조회. 운영 탭의 순차 대기열(createFlow)과 따로 바로 부른다. 같은 키로 탭을 누르기 전에 미리 받아 둘 수 있고(usePrefetchUsers),
 *  검색·거르기·쪽을 바꿀 때는 이전 목록을 둔 채 새로 받는다. 이름·이메일이 들어 있어 기기에는 저장하지 않는다. */
const usersKey = (only: UsersOnly, query: string, page: number) => ['admin-users', only, query, page] as const;
const USERS_FRESH_MS = 5_000;
function usersFetch(provider: ReturnType<ReturnType<typeof useDataProvider>>, only: UsersOnly, query: string, page: number, pageSize: number) {
  return () => provider.getList<BaseRecord>({
    resource: 'users', pagination: { currentPage: page, pageSize, mode: 'server' },
    filters: [{ field: 'q', operator: 'eq', value: query }, { field: 'only', operator: 'eq', value: only }],
  });
}
export function useAdminUsers(only: UsersOnly, query: string, page: number, pageSize: number) {
  const provider = useDataProvider()();
  return useQuery({
    queryKey: usersKey(only, query, page),
    queryFn: usersFetch(provider, only, query, page, pageSize),
    placeholderData: keepPreviousData, staleTime: USERS_FRESH_MS,
  });
}
/** 사용자 탭 위에 마우스를 올리거나 누르기 시작할 때 첫 쪽을 미리 받는다(이미 받았으면 건너뜀). */
export function usePrefetchUsers(pageSize: number) {
  const client = useQueryClient();
  const provider = useDataProvider()();
  return () => { void client.prefetchQuery({ queryKey: usersKey('all', '', 1), queryFn: usersFetch(provider, 'all', '', 1, pageSize), staleTime: USERS_FRESH_MS }); };
}
