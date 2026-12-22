// 에브리타임 연결: 관리자가 내보낸 쿠키를 ops 함수로 보낸다. 쿠키 글은 요청 본문에만 두고 화면 상태·로그·오류 기록에 남기지 않는다.
export type EverytimeInput = { text: string } | { etsid: string; xEtDevice: string };

export interface EverytimeStatus {
  connected: boolean; updated_at: string | null; last_success_at: string | null;
  last_failure_at: string | null; last_failure_kind: string | null; backoff_until: string | null;
}

/** 다시 로그인이 필요한지: 연결이 없거나, 연결한 뒤에 세션 만료 실패가 났을 때. 연결 전의 옛 실패는 세지 않는다. */
export function needsLogin(status: EverytimeStatus | null | undefined): boolean {
  if (!status) return false;
  if (!status.connected) return true;
  if (status.last_failure_kind !== 'session') return false;
  return !status.updated_at || !status.last_failure_at || Date.parse(status.last_failure_at) >= Date.parse(status.updated_at);
}

export function buildOpsRequest(input: EverytimeInput, userAgent: string): Record<string, string> {
  const base = { action: 'everytime_session', userAgent };
  return 'text' in input ? { ...base, text: input.text } : { ...base, etsid: input.etsid.trim(), x_et_device: input.xEtDevice.trim() };
}

export type ConnectResult = { ok: true } | { ok: false; message: string };
const FALLBACK = '연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.';

/** 쿠키는 이 함수 밖으로 나가지 않는다(로그 없음). 서버의 {error} 한국어 문구를 그대로 보여 준다. */
export async function postEverytimeSession(
  endpoint: string, token: string, input: EverytimeInput, userAgent: string, doFetch: typeof fetch = fetch,
): Promise<ConnectResult> {
  try {
    const response = await doFetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(buildOpsRequest(input, userAgent)),
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    return { ok: false, message: typeof body?.error === 'string' && body.error ? body.error : FALLBACK };
  } catch {
    return { ok: false, message: FALLBACK };
  }
}
