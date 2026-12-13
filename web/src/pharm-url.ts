const ARTICLE = /^https:\/\/pharm\.skku\.edu\/bbs\/board\.php\?bo_table=notice&wr_id=[0-9]+$/;
const IMAGE = /^https:\/\/pharm\.skku\.edu\/data\/(?:file\/notice|editor\/[0-9]{4})\/[a-zA-Z0-9_-]+\.(?:png|jpe?g|gif|webp)$/i;

export function isPharmArticle(value: string): boolean {
  return ARTICLE.test(value) && !/[\x00-\x20\x7f]/.test(value);
}

export function allowPharmBodyUrl(value: string, image: boolean): boolean {
  try {
    const url = new URL(value);
    const authority = value.match(/^https?:\/\/([^/?#]*)/i)?.[1].toLowerCase() ?? '';
    if (!url.hostname.includes('pharm.skku.edu') && !authority.includes('pharm.skku.edu')) return true;
    return image ? IMAGE.test(value) && /^\/data\/(?:file\/notice|editor\/)/.test(url.pathname)
      && !/[\x00-\x20\x7f]/.test(value) : isPharmArticle(value);
  } catch {
    return false;
  }
}
