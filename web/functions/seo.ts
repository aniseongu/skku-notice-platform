import { escapeHtml, isNoticeId, injectMeta, searchDescription, type ShareNotice } from './share-meta.ts';
import { SOLID_BUTTON, NOTE_TEXT } from '../src/cls.ts';

export const SITE_URL = 'https://skku-notice-platform.pages.dev';
export const SITE_DESCRIPTION = '성균관대 본교와 학과의 공지, 장학 소식을 한곳에서 확인하세요. 인턴·현장실습 공고와 동아리·학회 모집 글도 함께 볼 수 있고, 저장한 공지는 마감 전에 알림을 보내 드립니다.';
export const SITE_TITLE = '성균관대 공지 모아보기, 성공 · 학과 공지와 인턴 알림';
const SITE_ALT_NAMES = ['성균관대 공지 알림', '성대 공지 알림', 'SKKU 공지 알림', '성균관대 공지 모아보기', '성대 공지 모아보기', 'SKKU Notice'];
export interface PublicEnv { SUPABASE_URL?: string; SUPABASE_PUBLISHABLE_KEY?: string }
export interface CacheContext { request: Request; waitUntil?: (promise: Promise<unknown>) => void }

export const noticeUrl = (id: string): string => `${SITE_URL}/?notice=${encodeURIComponent(id)}`;
export const jsonLd = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

export function cacheFor(request: Request): string {
  return new URL(request.url).origin === SITE_URL ? 'index, follow' : 'noindex, follow';
}

export async function rpc(env: PublicEnv, name: string, body: object, timeoutMs = 4000): Promise<unknown> {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) throw new Error('Public database is unavailable');
  const response = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, authorization: `Bearer ${env.SUPABASE_PUBLISHABLE_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error('Public database request failed');
  return response.json();
}

// Only callers constructing a public, normalized key may use this helper. Never pass cookies or user responses.
export async function publicCache(context: CacheContext, keyUrl: string, create: () => Promise<Response>): Promise<Response> {
  const cache = (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default;
  const key = new Request(keyUrl);
  try { const found = await cache?.match(key); if (found) return found; } catch { /* Cache failure must not break public pages. */ }
  const response = await create();
  if (cache && response.ok && !response.headers.has('set-cookie') && !response.headers.get('cache-control')?.includes('no-store')) {
    const write = cache.put(key, response.clone()).catch(() => undefined);
    if (context.waitUntil) context.waitUntil(write); else await write;
  }
  return response;
}

export interface FeedEntry { id: string; title: string; source_name: string; posted_on: string; changed_at: string | null }
export function parseFeed(data: unknown): FeedEntry[] {
  if (!Array.isArray(data) || data.length > 50) throw new Error('Invalid public feed');
  const entries = data as FeedEntry[];
  for (const n of entries) if (!n || !isNoticeId(n.id) || typeof n.title !== 'string' || typeof n.source_name !== 'string' || !Number.isFinite(Date.parse(n.changed_at ?? n.posted_on))) throw new Error('Invalid feed entry');
  return entries;
}

// 검색로봇이 사이트맵 없이도 공지를 찾도록 첫 화면 서버 HTML에 두는 링크. 한 화면 높이인 본문 아래라 앱이 뜨기 전 모습은 그대로고,
// 자바스크립트가 켜지면 앱이 화면 전체를 바꾼다. 누구에게나 같은 내용을 보내고 CSS로 숨기지 않는다.
function recentLinks(recent: FeedEntry[], heading = '최근 공지'): string {
  if (!recent.length) return '';
  const items = recent.map(n => `<li><a class="flex min-h-[44px] flex-col justify-center rounded-md py-[8px] text-ink no-underline active:bg-hover [@media(hover:hover)]:hover:bg-hover" href="${escapeHtml(noticeUrl(n.id))}"><span class="text-[15px] leading-[22px] [overflow-wrap:anywhere]">${escapeHtml(n.title)}</span><span class="${NOTE_TEXT}">${escapeHtml(n.source_name)}${n.posted_on ? ` · ${escapeHtml(n.posted_on)}` : ''}</span></a></li>`).join('');
  return `<nav class="mx-auto max-w-[760px] px-[20px] pb-[32px] text-ink" aria-labelledby="recent-notices"><h2 id="recent-notices" class="m-0 mb-[8px] text-[17px] leading-[24px]">${escapeHtml(heading)}</h2><ul class="m-0 list-none p-0">${items}</ul></nav>`;
}

export interface SitemapPage { pages: number; notices: { id: string; lastmod: string }[] }
export function parseSitemapPage(data: unknown): SitemapPage {
  const page = data as SitemapPage;
  if (!page || !Number.isInteger(page.pages) || page.pages < 1 || page.pages > 50000 || !Array.isArray(page.notices) || page.notices.length > 1000) throw new Error('Invalid sitemap data');
  for (const n of page.notices) {
    if (!n || !isNoticeId(n.id) || typeof n.lastmod !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(n.lastmod) || !Number.isFinite(Date.parse(n.lastmod))) throw new Error('Invalid sitemap entry');
  }
  return page;
}

export function sitemapXml(page: SitemapPage, index: boolean, pageNumber: number): string {
  const prefix = '<?xml version="1.0" encoding="UTF-8"?>\n';
  if (index && page.pages > 1) {
    return prefix + '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      Array.from({ length: page.pages }, (_, i) => `<sitemap><loc>${SITE_URL}/sitemap.xml?page=${i}</loc></sitemap>`).join('') + '</sitemapindex>';
  }
  return prefix + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    (pageNumber === 0 ? `<url><loc>${SITE_URL}/</loc></url>` : '') + page.notices.map(n =>
      `<url><loc>${escapeHtml(noticeUrl(n.id))}</loc><lastmod>${n.lastmod.length === 10 ? n.lastmod : new Date(n.lastmod).toISOString()}</lastmod></url>`).join('') + '</urlset>';
}

function withHead(html: string, tags: string): string {
  // This block is replaced as a unit so a notice never inherits the homepage canonical/graph.
  return html.replace(/<!-- public-seo -->[\s\S]*?<!-- \/public-seo -->/g, '').replace('</head>', `${tags}\n</head>`);
}

export function renderPublicContent(html: string, notice?: ShareNotice, id?: string, recent: FeedEntry[] = []): string {
  if (!html.includes('</head>')) return html;
  const pageUrl = notice && id ? noticeUrl(id) : `${SITE_URL}/`;
  const website = { '@type': 'WebSite', name: '성공', url: `${SITE_URL}/` };
  const structured = notice ? {
    '@context': 'https://schema.org', '@type': 'Article', headline: notice.title,
    description: searchDescription(notice), url: pageUrl, mainEntityOfPage: pageUrl, inLanguage: 'ko',
    publisher: { '@type': 'Organization', name: '성공', url: `${SITE_URL}/` }, isPartOf: website,
    ...(notice.posted_on && /^\d{4}-\d{2}-\d{2}$/.test(notice.posted_on) ? { datePublished: notice.posted_on } : {}),
  } : { '@context': 'https://schema.org', '@type': 'WebSite', name: '성공', alternateName: SITE_ALT_NAMES, url: pageUrl, description: SITE_DESCRIPTION, inLanguage: 'ko' };
  const breadcrumb = notice ? { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
    { '@type': 'ListItem', position: 1, name: '성공', item: `${SITE_URL}/` },
    { '@type': 'ListItem', position: 2, name: notice.source_name },
  ] } : null;
  const tags = `<!-- public-seo -->
  <link rel="canonical" href="${escapeHtml(pageUrl)}">
  <link rel="alternate" type="application/rss+xml" title="성공 새 공지" href="${SITE_URL}/rss.xml">
  ${notice ? '' : `<meta property="og:type" content="website"><meta property="og:title" content="${SITE_TITLE}"><meta property="og:description" content="${SITE_DESCRIPTION}"><meta property="og:url" content="${pageUrl}"><meta property="og:site_name" content="성공">`}
  <script type="application/ld+json">${jsonLd(structured)}</script>
  ${breadcrumb ? `<script type="application/ld+json">${jsonLd(breadcrumb)}</script>` : ''}
  <script>try{var li=Object.keys(localStorage).some(function(k){return /^sb-.*-auth-token$/.test(k)});if(li)document.title='성공';if(li||${notice ? 'false' : 'true'}){var s=document.createElement('style');s.textContent='[data-ssr]{display:none}body:has([data-ssr]){background:light-dark(oklch(0.996 0.002 163),oklch(0.215 0.008 163))}';document.head.appendChild(s)}}catch(e){}</script>
  <!-- /public-seo -->`;
  let out = withHead(notice ? injectMeta(html, notice, pageUrl) : html, tags);
  // 검색 결과 제목: 첫 화면은 서비스 설명을, 공지는 끝에 사이트 이름을 붙인다(og:title은 공지 제목 그대로).
  const docTitle = notice ? `${escapeHtml(notice.title.length > 80 ? `${notice.title.slice(0, 79)}…` : notice.title)} · 성공` : SITE_TITLE;
  out = out.replace(/<title>[^<]*<\/title>/, () => `<title>${docTitle}</title>`);
  const title = notice?.title ?? '성균관대 공지 모아보기, 성공';
  const text = notice?.body ?? (notice?.body_private ? '자세한 내용은 원문에서 확인해 주세요' : '');
  const source = notice ? `<p class="${NOTE_TEXT}">${escapeHtml(notice.source_name)}${notice.posted_on ? ` · ${escapeHtml(notice.posted_on)}` : ''}</p>` : '';
  const dueMatch = notice?.deadline && /^(\d{4})-(\d{2})-(\d{2})/.exec(notice.deadline);
  const facts = notice ? [dueMatch ? `마감 ${Number(dueMatch[2])}월 ${Number(dueMatch[3])}일` : '', notice.category ?? ''].filter(Boolean) : [];
  const factLine = facts.length ? `<p class="${NOTE_TEXT}">${facts.map(escapeHtml).join(' · ')}</p>` : '';
  const link = notice?.url ? `<a class="${SOLID_BUTTON} inline-flex items-center justify-center no-underline" href="${escapeHtml(notice.url)}" target="_blank" rel="noopener noreferrer">원문 보기</a>` : '';
  const bodyClass = 'w-full whitespace-pre-wrap text-[15px] leading-[26px] [overflow-wrap:anywhere]';
  const body = notice ? `<div class="${bodyClass}">${escapeHtml(text)}</div>` :
    `<h2 class="m-0 text-[17px] leading-[24px]">학교와 학과의 새 소식</h2><p class="m-0 ${bodyClass}">성균관대 공지사항과 학과 공지, 장학 소식을 한곳에서 찾아볼 수 있습니다. 인턴이나 현장실습을 찾거나 새로 들어갈 동아리나 학회를 알아볼 때도 함께 살펴보세요. 관심 있는 공지를 저장하면 마감 알림을 받을 수 있습니다.</p>`;
  // PC 폭에서는 앱 CSS가 body 스크롤을 잠근다(desktop.css). 앱이 뜨기 전 서버 본문은 이 상자 안에서 스크롤한다.
  const content = `<notice-app><div data-ssr class="min-[720px]:h-dvh min-[720px]:overflow-y-auto"><main class="mx-auto min-h-dvh max-w-[760px] px-[20px] py-[32px] text-ink"><article class="flex flex-col items-start gap-[16px]">${source}${factLine}<h1 class="m-0 w-full whitespace-normal text-[22px] leading-[32px] [overflow-wrap:anywhere]">${escapeHtml(title)}</h1>${body}${link}<noscript><p class="${NOTE_TEXT}">로그인과 알림 설정은 자바스크립트를 켜면 이용할 수 있습니다</p></noscript></article></main>${notice ? recentLinks(recent.filter(n => n.id !== id).slice(0, 5), '다른 최근 공지') : recentLinks(recent)}</div></notice-app>`;
  out = out.replace('<div id="app"></div>', () => `<div id="app">${content}</div>`);
  return out;
}
