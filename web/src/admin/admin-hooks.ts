import { useCustom, useList, type BaseRecord, type HttpError } from '@refinedev/core';
import { createContext, useContext, useEffect } from 'react';
import type { AdminStore } from './admin-cache';

/** 캐시 저장소. 계정마다 따로이고, 없으면(null) 캐시 없이 동작한다. */
export const StoreContext = createContext<AdminStore | null>(null);

const RECENT = 'admin_server_recent';

/** 단건 함수 호출. 같은 요청의 마지막 값이 있으면 먼저 보여 주고(오래된 값으로 표시) 바로 새로 받는다. */
export function useAdminCustom<T extends BaseRecord>(url: string, options: { payload?: Record<string, unknown>; refetchInterval?: number; enabled?: boolean; keepPrevious?: boolean; retry?: number } = {}) {
  const store = useContext(StoreContext);
  const name = url === RECENT ? null : `${url}|${JSON.stringify(options.payload ?? {})}`;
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
