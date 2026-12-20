const HOST = 'skkustartup.kr';
const IMAGE_HOST = 'skkustartup-s3.s3.ap-northeast-2.amazonaws.com';
const ARTICLE = /^https:\/\/skkustartup\.kr\/notice_s\/[0-9]+$/;
const IMAGE = /^https:\/\/skkustartup-s3\.s3\.ap-northeast-2\.amazonaws\.com\/files\/attach\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const CONTROL = /[\x00-\x20\x7f]/;

export function isStartupArticle(value: string): boolean {
  return ARTICLE.test(value) && !CONTROL.test(value);
}

export function isStartupHost(host: string): boolean {
  return host.includes(HOST) || host.includes(IMAGE_HOST);
}

export function allowStartupBodyUrl(value: string, image: boolean): boolean {
  try {
    const url = new URL(value);
    const authority = value.match(/^https?:\/\/([^/?#]*)/i)?.[1].toLowerCase() ?? '';
    if (!isStartupHost(url.hostname) && !isStartupHost(authority)) return true;
    return image ? IMAGE.test(value) && !CONTROL.test(value) : isStartupArticle(value);
  } catch {
    return false;
  }
}
