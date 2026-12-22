/** 클라이언트 오류를 개인정보 없이 모은다. 보내는 값은 종류, 짧은 메시지·스택, 화면 이름, 앱 버전, 브라우저 종류뿐이다.
 *  사용자·기기 식별 정보와 공지 본문·입력은 보내지 않고, 보내기가 실패해도 앱에는 아무 영향이 없다. */
export type ErrorKind = 'error' | 'rejection' | 'react' | 'handled';
export interface ErrorPayload { p_kind: ErrorKind; p_message: string; p_stack: string | null; p_route: string; p_version: string; p_ua: string }

import { isRestricted } from './service-restriction.ts';

const MAX_PER_SESSION = 10;

/** 주소의 쿼리·해시를 지우고 이메일·JWT·긴 토큰 모양 글자를 가린 뒤 자른다. */
export function sanitize(text: unknown, max: number): string {
  // 정규식 전에 먼저 자른다.
  let value = (typeof text === 'string' ? text : '').slice(0, max * 4);
  value = value.replace(/(chrome|moz|safari|ms-browser)-extension:\/\/[^\s)'"]*/g, '[extension]');
  value = value.replace(/(https?:\/\/[^\s?#)'"]*)[?#][^\s)'"]*/g, '$1');
  value = value.replace(/(\/[A-Za-z0-9._/-]*)[?#][^\s)'"]*/g, '$1');
  value = value.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  value = value.replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '[token]');
  value = value.replace(/[A-Za-z0-9_-]{32,}/g, '[token]');
  return value.slice(0, max);
}

/** 브라우저 종류와 모바일 여부만 남긴다(원문 UA는 보내지 않는다). */
export function uaFamily(ua: string): string {
  const family = /SamsungBrowser/i.test(ua) ? 'Samsung' : /Whale/i.test(ua) ? 'Whale' : /Firefox|FxiOS/i.test(ua) ? 'Firefox'
    : /Edg\//i.test(ua) ? '기타' : /Chrome|CriOS/i.test(ua) ? 'Chrome' : /Safari/i.test(ua) ? 'Safari' : '기타';
  return `${family}${/Mobi|Android|iPhone|iPad/i.test(ua) ? ' 모바일' : ''}`;
}

/** 화면 이름만(공지 번호·검색어 같은 값은 넣지 않는다). */
const KNOWN_VIEWS = new Set(['all', 'intern', 'coop', 'club', 'saved']);

// 링크로 들어온 임의 값이 그대로 실리지 않게 알려진 화면 이름만 남긴다.
export function routeName(search: string, pathname = '/'): string {
  const params = new URLSearchParams(search);
  const view = params.get('view');
  if (view === 'settings') {
    const section = params.get('section');
    return section && /^[a-z-]{1,20}$/.test(section) ? `settings:${section}` : 'settings';
  }
  if (view && KNOWN_VIEWS.has(view)) return view;
  if (params.has('notice')) return 'notice';
  return pathname === '/' ? 'home' : 'page';
}

/** 객체를 통째로 직렬화하지 않는다(입력·응답 본문이 섞일 수 있다). 이름·코드·메시지 문자열만 쓴다. */
export function describe(error: unknown): { message: string; stack: string | null } {
  if (error instanceof Error) return { message: `${error.name}: ${error.message}`, stack: error.stack ?? null };
  if (typeof error === 'string') return { message: error, stack: null };
  if (error && typeof error === 'object') {
    const { name, code, message } = error as Record<string, unknown>;
    const parts = [name, code, message].filter((value): value is string | number => typeof value === 'string' || typeof value === 'number');
    return { message: parts.length ? parts.join(': ') : 'non-error value', stack: null };
  }
  return { message: String(error), stack: null };
}

/** 정보가 없거나 우리 코드가 아닌 잡음: 브라우저의 ResizeObserver 알림, 교차 출처 "Script error.", 확장 프로그램 스택. */
export function isNoise(message: string, stack: string | null): boolean {
  return /ResizeObserver loop/i.test(message) || /^(uncaught )?script error\.?$/i.test(message.trim())
    || /(chrome|moz|safari|ms-browser)-extension:\/\//i.test(`${message}\n${stack ?? ''}`);
}

export interface Reporter {
  report: (kind: ErrorKind, error: unknown, label?: string) => void;
  /** 시험용: 지금까지 보낸 수. */
  sent: () => number;
}

export function createReporter(options: {
  enabled: boolean; version: string; ua: string; route: () => string; send: (payload: ErrorPayload) => void;
}): Reporter {
  const seen = new Set<string>();
  let count = 0;
  return {
    sent: () => count,
    report(kind, error, label) {
      if (!options.enabled || count >= MAX_PER_SESSION) return;
      try {
        const { message: raw, stack: rawStack } = describe(error);
        if (isNoise(raw, rawStack)) return;
        const message = sanitize(label ? `${label}: ${raw}` : raw, 300);
        if (!message) return;
        const stack = sanitize(rawStack, 1500) || null;
        const key = `${message}|${(stack ?? '').split('\n')[1] ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        count += 1;
        options.send({ p_kind: kind, p_message: message, p_stack: stack, p_route: options.route(), p_version: sanitize(options.version, 40), p_ua: options.ua });
      } catch { /* 오류 기록이 앱을 방해하지 않는다 */ }
    },
  };
}

let reporter: Reporter | null = null;

function post(payload: ErrorPayload) {
  const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
  if (!url || !key || !key.startsWith('sb_publishable_') || isRestricted()) return;
  try {
    void fetch(`${url}/rest/v1/rpc/report_client_error`, {
      method: 'POST', keepalive: true, credentials: 'omit',
      headers: { apikey: key, 'content-type': 'application/json' }, body: JSON.stringify(payload),
    }).catch(() => undefined);
  } catch { /* 조용히 무시 */ }
}

/** 앱 시작 때 한 번 부른다. 개발 서버와 자동 시험 브라우저에서는 보내지 않는다. */
export function startErrorReporting(): void {
  if (reporter || typeof window === 'undefined') return;
  const enabled = !import.meta.env.DEV && !(navigator as Navigator & { webdriver?: boolean }).webdriver;
  reporter = createReporter({ enabled, version: __APP_VERSION__, ua: uaFamily(navigator.userAgent), route: () => routeName(location.search, location.pathname), send: post });
  window.addEventListener('error', (event) => {
    // 스크립트·그림 불러오기 실패(target이 요소)와 교차 출처 "Script error."는 정보가 없어 건너뛴다.
    if (event.target && event.target !== window) return;
    reporter?.report('error', event.error ?? event.message);
  });
  window.addEventListener('unhandledrejection', (event) => reporter?.report('rejection', event.reason));
}

/** 처리는 했지만 원인을 나중에 알고 싶은 실패 지점에서 부른다(label은 지점 이름). */
export function reportHandled(label: string, error: unknown): void { reporter?.report('handled', error, label); }
/** React 오류 경계에서 부른다. */
export function reportReactError(error: unknown): void { reporter?.report('react', error); }
