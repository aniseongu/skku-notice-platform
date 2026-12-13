const ARTICLE = /^https:\/\/www\.skkumed\.ac\.kr\/community_notice_w\.asp\?bcode=nt&number=[0-9]+$/;
const IMAGE = /^https:\/\/www\.skkumed\.ac\.kr\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:png|jpe?g|gif|webp)$/i;

export function isMedArticle(value: string): boolean {
  return ARTICLE.test(value) && !/[\x00-\x20\x7f]/.test(value);
}

export function allowMedBodyUrl(value: string, image: boolean): boolean {
  try {
    const url = new URL(value);
    const authority = value.match(/^https?:\/\/([^/?#]*)/i)?.[1].toLowerCase() ?? '';
    if (!url.hostname.includes('skkumed.ac.kr') && !authority.includes('skkumed.ac.kr')) return true;
    return image ? IMAGE.test(value) && !/[\x00-\x20\x7f]/.test(value)
      && !url.pathname.includes('/../') : isMedArticle(value);
  } catch {
    return false;
  }
}
