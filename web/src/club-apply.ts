// 동아리·학회 모집 글의 링크 검사. apply_url과 원글 주소는 다른 사람이 쓴 글에서 왔으므로 믿지 않고, 아래 조건을 모두 만족할 때만 연다.
function plainHttps(value: string | null | undefined): URL | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  return url;
}

const FORM_HOSTS = new Set(['forms.gle', 'forms.office.com', 'form.naver.com', 'tally.so']);

/** 지원하기 단추로 열어도 되는 지원서 주소(구글·오피스·네이버 폼, Tally, Typeform)만 돌려준다. 아니면 null. */
export function safeApplyUrl(value: string | null | undefined): string | null {
  const url = plainHttps(value);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const ok = FORM_HOSTS.has(host)
    || host.endsWith('.typeform.com')
    || (host === 'docs.google.com' && url.pathname.startsWith('/forms/'));
  return ok ? url.href : null;
}

/** 에브리타임 원글 주소. 호스트가 everytime.kr 그대로일 때만 연다. */
export function safeEverytimeUrl(value: string | null | undefined): string | null {
  const url = plainHttps(value);
  return url && url.hostname.toLowerCase() === 'everytime.kr' ? url.href : null;
}
