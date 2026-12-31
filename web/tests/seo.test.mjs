import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderPublicContent, SITE_DESCRIPTION, SITE_URL, parseSitemapPage, sitemapXml, publicCache } from '../functions/seo.ts';
import { onRequestGet as sitemap, onRequestHead } from '../functions/sitemap.xml.ts';
import { onRequestGet as rss, feedXml } from '../functions/rss.xml.ts';
import { onRequestGet as home, onRequestHead as homeHead } from '../functions/index.ts';

const HTML='<html><head><title>성공</title><meta name="description" content="기본"><meta name="google-site-verification" content="keep"></head><body><div id="app"></div></body></html>';
const env={SUPABASE_URL:'https://public.supabase.co',SUPABASE_PUBLISHABLE_KEY:'public',ASSETS:{fetch:async()=>new Response(HTML,{headers:{'content-type':'text/html',etag:'build-1'}})}};
const notice={title:'공지 </script><script>bad()</script>',source_name:'학과 & 소식',deadline:null,posted_on:'2026-11-27',body:'본문 <img src=x onerror=bad()>\n둘째 줄',url:'https://school.test/1'};
const data={pages:2,notices:[{id:'school/1',lastmod:'2026-11-27'}]};
const context=(path,extra={})=>({request:new Request(SITE_URL+path),env,...extra});

test('public notice is rendered before JavaScript with one canonical and safe matching JSON-LD',()=>{
  const html=renderPublicContent(HTML,notice,'school/1');
  assert.equal((html.match(/rel="canonical"/g)||[]).length,1);
  assert.ok(html.includes('href="'+SITE_URL+'/?notice=school%2F1"'));
  assert.ok(html.includes('&lt;img src=x onerror=bad()&gt;'));
  assert.ok(!html.includes('<script>bad'));
  const json=JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(json.headline,notice.title); assert.equal(json.datePublished,notice.posted_on);
  assert.ok(html.includes('<notice-app>')); assert.ok(html.includes('원문 보기'));
  assert.ok(html.includes('content="keep"'));
  assert.ok(html.includes('<title>공지 &lt;/script&gt;&lt;script&gt;bad()&lt;/script&gt; · 성공</title>'));
  assert.ok(!html.includes('<title>성공</title>'));
});
test('homepage has a descriptive title, introduction and website schema without fictional dates',()=>{
  const html=renderPublicContent(HTML);
  assert.ok(html.includes('"@type":"WebSite"')); assert.ok(!html.includes('dateModified'));
  assert.ok(html.includes(SITE_URL+'/rss.xml'));
  const title=html.match(/<title>([^<]+)<\/title>/)[1];
  assert.equal(title,'성균관대 공지 모아보기, 성공 · 학과 공지와 인턴 알림');
  assert.ok(title.length<=60);
  const schema=JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  for (const name of ['성균관대 공지 모아보기', '성대 공지 모아보기', 'SKKU Notice']) assert.ok(schema.alternateName.includes(name));
  assert.match(html, /<h1 [^>]*>성균관대 공지 모아보기, 성공<\/h1><h2 [^>]*>[^<]+<\/h2><p [^>]*>성균관대 공지사항/);
});
test('homepage and manifest share the same description',async()=>{
  const index=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const vite=await readFile(new URL('../vite.config.ts',import.meta.url),'utf8');
  assert.ok(SITE_DESCRIPTION.length>=80 && SITE_DESCRIPTION.length<=110);
  assert.equal(index.match(/<meta name="description" content="([^"]*)">/)[1],SITE_DESCRIPTION);
  assert.equal(vite.match(/description: '([^']+)'/)[1],SITE_DESCRIPTION);
  const html=renderPublicContent(index);
  assert.equal(html.match(/og:description" content="([^"]*)"/)[1],SITE_DESCRIPTION);
  assert.doesNotMatch(html, /<meta name="keywords"/i);
});
test('sitemap index/parts encode public URLs and retain source modification dates',()=>{
  assert.ok(sitemapXml(data,true,0).includes('<sitemapindex'));
  assert.ok(sitemapXml(data,true,0).includes('/sitemap.xml?page=1'));
  const part=sitemapXml(data,false,0);
  assert.ok(part.includes('school%2F1')); assert.ok(part.includes('<lastmod>2026-11-27</lastmod>'));
  assert.ok(!sitemapXml(data,false,1).includes('<loc>'+SITE_URL+'/</loc>'));
  for(const bad of [null,{pages:0,notices:[]},{pages:1,notices:[{id:'../bad',lastmod:'2026-11-27'}]},{pages:1,notices:[{id:'s/1',lastmod:'bad'}]}]) assert.throws(()=>parseSitemapPage(bad));
});
test('sitemap HTTP, pagination, HEAD, normalized keys, preview noindex, and noncached failures',async()=>{
  const saved=globalThis.fetch;
  try {
    let calls=0;
    globalThis.fetch=async(u,init)=>{calls++; assert.ok(String(u).endsWith('/get_public_sitemap')); assert.equal(init.headers.authorization,'Bearer public'); return Response.json(data);};
    const index=await sitemap(context('/sitemap.xml?utm_source=test'));
    assert.equal(index.status,200); assert.match(index.headers.get('content-type'),/application\/xml/); assert.match(await index.text(),/sitemapindex/);
    assert.equal(index.headers.get('cache-control'),'public, max-age=600');
    const part=await sitemap(context('/sitemap.xml?page=1')); assert.match(await part.text(),/urlset/);
    const head=await onRequestHead(context('/sitemap.xml')); assert.equal(await head.text(),'');
    const preview=await sitemap({...context('/sitemap.xml'),request:new Request('https://dev.skku-notice-platform.pages.dev/sitemap.xml')}); assert.match(preview.headers.get('x-robots-tag'),/noindex/);
    for(const page of ['-1','50000','1.2','foo','01','0%26code=abc']) assert.equal((await sitemap(context('/sitemap.xml?page='+page))).status,404);
    assert.equal(calls,4);
    assert.equal((await sitemap(context('/sitemap.xml?page=2'))).status,404);
    globalThis.fetch=async()=>new Response('no',{status:500});
    const fail=await sitemap(context('/sitemap.xml')); assert.equal(fail.status,503); assert.equal(fail.headers.get('cache-control'),'no-store');
  } finally { globalThis.fetch=saved; }
});
test('public cache reuses successes, does not forward cookies, and retries failures',async()=>{
  const saved=globalThis.caches;
  const map=new Map(); const seen=[];
  globalThis.caches={default:{match:async r=>{seen.push(r);return map.get(r.url)?.clone();},put:async(r,res)=>map.set(r.url,res)}};
  try {
    let calls=0; const key=SITE_URL+'/test'; const create=async()=>{calls++;return new Response('public');};
    await publicCache(context('/',{request:new Request(SITE_URL,{headers:{cookie:'private'}})}),key,create);
    await publicCache(context('/'),key,create); assert.equal(calls,1); assert.equal(seen[0].headers.get('cookie'),null);
    for(let i=0;i<2;i++) await publicCache(context('/'),key+'fail',async()=>{calls++;return new Response('fail',{status:503});});
    assert.equal(calls,3);
  } finally { globalThis.caches=saved; }
});
test('homepage private/push queries skip public RPC; valid notices prerender and absent/transient responses differ',async()=>{
  const saved=globalThis.fetch;
  try {
    globalThis.fetch=async()=>{assert.fail('private query must not request public data');};
    for(const qs of ['?notice=s%2F1&push=1','?view=settings','?notice=s%2F1&code=private','?tab=saved']) {
      const response=await home(context('/'+qs)); assert.equal(response.headers.get('cache-control'),'private, no-store'); assert.match(response.headers.get('x-robots-tag'),/noindex/);
    }
    const root=await home(context('/')); assert.ok((await root.text()).includes('"@type":"WebSite"'));
    globalThis.fetch=async()=>Response.json([notice]);
    const good=await home(context('/?notice=school%2F1&utm_source=tracking')); const html=await good.text(); assert.ok(html.includes('&lt;img')); assert.ok(!html.includes('utm_source=tracking'));
    globalThis.fetch=async()=>Response.json([]); assert.equal((await home(context('/?notice=s%2F1'))).status,404);
    globalThis.fetch=async()=>new Response('fail',{status:500}); const bad=await home(context('/?notice=s%2F1')); assert.equal(bad.status,503); assert.equal(bad.headers.get('cache-control'),'no-store');
  } finally {globalThis.fetch=saved;}
});
test('RSS escapes titles, shares production notice URLs, and returns proper MIME type',async()=>{
  const entries=[{id:'coop/1',title:'<제목> & 안내',source_name:'현장실습',posted_on:'2026-11-27',changed_at:null}];
  const xml=feedXml(entries); assert.ok(xml.includes('&lt;제목&gt; &amp; 안내')); assert.ok(xml.includes('coop%2F1')); assert.ok(xml.includes('Thu, 26 Nov 2026 15:00:00 GMT'));
  assert.ok(!feedXml([{...entries[0],title:'잘못된\u0001문자\ud800'}]).includes('\u0001'));
  const saved=globalThis.fetch; try {globalThis.fetch=async()=>Response.json(entries);const response=await rss(context('/rss.xml'));assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/application\/rss\+xml/);} finally{globalThis.fetch=saved;}
});
test('ownership verification files remain byte-identical to their public tokens',async()=>{
  for(const name of ['google4da781af427eb6cf','naver5876662b897f95fc680e70b62483c30f']) {
    const provider=name.startsWith('google')?'google':'naver';
    assert.equal(await readFile(new URL('../public/'+name+'.html',import.meta.url),'utf8'),`${provider}-site-verification: ${name}.html`);
  }
});

test('a HEAD request cannot cache an empty page for subsequent GET requests',async()=>{
  const saved=globalThis.caches;
  const map=new Map();
  globalThis.caches={default:{match:async r=>map.get(r.url)?.clone(),put:async(r,res)=>map.set(r.url,res)}};
  const backend={...env,ASSETS:{fetch:async request=>new Response(request.method==='HEAD'?null:HTML,{headers:{'content-type':'text/html',etag:'head-build'}})}};
  try {
    const response=await homeHead({request:new Request(SITE_URL+'/',{method:'HEAD'}),env:backend});
    assert.equal(await response.text(),'');
    const get=await home({request:new Request(SITE_URL+'/'),env:backend});
    assert.ok((await get.text()).includes('<notice-app>'));
  } finally {globalThis.caches=saved;}
});

test('static-asset conditional and range requests cannot bypass or poison dynamic HTML',async()=>{
  const backend={...env,ASSETS:{fetch:async request=>{
    if(request.headers.has('if-modified-since')||request.headers.has('if-none-match')) return new Response(null,{status:304});
    if(request.headers.has('range')) return new Response(HTML.slice(0,20),{status:206,headers:{'content-type':'text/html'}});
    return new Response(HTML,{headers:{'content-type':'text/html','last-modified':'Fri, 27 Nov 2026 00:00:00 GMT'}});
  }}};
  for(const headers of [{'if-modified-since':'Fri, 27 Nov 2026 00:00:00 GMT'},{'if-none-match':'asset-etag'},{range:'bytes=0-20'}]){
    const response=await home({request:new Request(SITE_URL+'/',{headers}),env:backend});
    assert.equal(response.status,200);
    assert.ok((await response.text()).includes('<notice-app>'));
    assert.equal(response.headers.get('last-modified'),null);
  }
});

test('homepage links recent public notices below the app shell and stays up without the feed',async()=>{
  const saved={fetch:globalThis.fetch,caches:globalThis.caches};
  const map=new Map();
  globalThis.caches={default:{match:async r=>map.get(r.url)?.clone(),put:async(r,res)=>map.set(r.url,res)}};
  const entry={id:'school/1',title:'<장학> & "안내"',source_name:'학과 & 소식',posted_on:'2026-11-28',changed_at:null};
  try {
    globalThis.fetch=async()=>new Response('fail',{status:500});
    const down=await home(context('/'));
    assert.equal(down.status,200); assert.equal(down.headers.get('cache-control'),'no-store');
    const empty=await down.text(); assert.ok(empty.includes('<notice-app>')); assert.ok(!empty.includes('<nav'));
    assert.equal(map.size,0);
    let calls=0;
    globalThis.fetch=async u=>{calls++; assert.ok(String(u).endsWith('/get_public_notice_feed')); return Response.json([entry]);};
    const up=await home(context('/?utm_source=x')); const html=await up.text();
    assert.equal(up.headers.get('cache-control'),'public, max-age=300');
    assert.ok(html.includes('</main><nav ')); assert.ok(html.includes('min-[720px]:overflow-y-auto'));
    assert.ok(html.includes(`href="${SITE_URL}/?notice=school%2F1"`));
    assert.ok(html.includes('&lt;장학&gt; &amp; &quot;안내&quot;')); assert.ok(!html.includes('<장학>'));
    await home(context('/')); assert.equal(calls,1);
    globalThis.fetch=async()=>Response.json([{...entry,id:'../bad'}]); map.clear();
    assert.ok(!(await (await home(context('/'))).text()).includes('<nav'));
  } finally { globalThis.fetch=saved.fetch; globalThis.caches=saved.caches; }
});

test('logged-in browsers hide the server-rendered body and long title before the app boots, crawlers still get both',()=>{
  const html=renderPublicContent(HTML,notice,'school/1');
  assert.ok(html.includes('<div data-ssr '));
  const script=html.match(/<script>(try\{var li=Object\.keys\(localStorage\).*?)<\/script>/s)[1];
  assert.ok(script.includes("document.title='성공'")); assert.ok(script.includes('[data-ssr]{display:none}')); assert.ok(script.includes('body:has([data-ssr])'));
  assert.ok(html.includes('원문 보기')); assert.ok(html.includes(' · 성공</title>'));
});

test('home page hides the server body for every browser with JS (no flash before the login screen), notice pages only for logged-in',()=>{
  const home=renderPublicContent(HTML);
  assert.ok(home.includes('if(li||true)'));
  const notice1=renderPublicContent(HTML,notice,'school/1');
  assert.ok(notice1.includes('if(li||false)'));
  assert.ok(home.includes('<div data-ssr ')); assert.ok(home.includes('성균관대 공지 모아보기, 성공</h1>'));   // 검색 로봇이 받는 HTML에는 그대로 있다
});

const feedEntry=(i,title='제목'+i)=>({id:'school/'+i,title,source_name:'학과',posted_on:'2026-11-2'+(i%10),changed_at:null});
const noticeRow={...notice,category:'장학 <b>',deadline:'2026-12-05'};

test('notice search description uses the body start while og/twitter descriptions stay as before',()=>{
  const long={...noticeRow,title:'제목',source_name:'학과',body:'가나다 '.repeat(100)};
  const html=renderPublicContent(HTML,long,'school/1');
  const meta=html.match(/<meta name="description" content="([^"]*)">/)[1];
  assert.ok(meta.startsWith('학과 · 2026-11-27 · 가나다 가나다')); assert.ok([...meta].length<=150);
  assert.equal(html.match(/og:description" content="([^"]*)"/)[1],'학과 · 마감 12월 5일');
  assert.equal(html.match(/twitter:description" content="([^"]*)"/)[1],'학과 · 마감 12월 5일');
  const nobody=renderPublicContent(HTML,{...long,body:undefined},'school/1');
  assert.equal(nobody.match(/<meta name="description" content="([^"]*)">/)[1],'학과 · 마감 12월 5일');
});
test('Article JSON-LD gains description, publisher, isPartOf and a breadcrumb without invented dates',()=>{
  const html=renderPublicContent(HTML,{...noticeRow,posted_on:undefined},'school/1');
  const blocks=[...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map(m=>JSON.parse(m[1]));
  const [article,crumbs]=blocks;
  assert.equal(blocks.length,2);
  assert.ok(article.description.startsWith('학과 & 소식 · 본문')); assert.equal(article.isPartOf['@type'],'WebSite'); assert.equal(article.publisher.name,'성공');
  assert.ok(!('datePublished' in article)); assert.ok(!('dateModified' in article));
  assert.equal(crumbs['@type'],'BreadcrumbList'); assert.deepEqual(crumbs.itemListElement.map(e=>e.name),['성공','학과 & 소식']);
  assert.ok(!html.includes('<script>bad'));
});
test('server body shows deadline and category only when present, escaped, plus up to five other recent links',()=>{
  const recent=[feedEntry(1),...[2,3,4,5,6,7].map(i=>feedEntry(i,'다른 <i>'+i))];
  const html=renderPublicContent(HTML,noticeRow,'school/1',recent);
  assert.ok(html.includes('마감 12월 5일 · 장학 &lt;b&gt;')); assert.ok(!html.includes('장학 <b>'));
  const nav=html.match(/<nav [\s\S]*<\/nav>/)[0];
  assert.ok(nav.includes('다른 최근 공지')); assert.equal((nav.match(/<li>/g)||[]).length,5);
  assert.ok(!nav.includes('school%2F1"')); assert.ok(nav.includes('다른 &lt;i&gt;2')); assert.ok(!nav.includes('<i>'));
  assert.ok(html.indexOf('</main><nav ')>0);
  const plain=renderPublicContent(HTML,{...notice,category:undefined},'school/1',[]);
  assert.ok(!plain.includes('마감 ')); assert.ok(!plain.includes('<nav'));
});
test('notice page fetches the feed in parallel, skips it on failure with only a short cache, and is not blocked by a slow feed',async()=>{
  const saved={fetch:globalThis.fetch,caches:globalThis.caches};
  const map=new Map();
  globalThis.caches={default:{match:async r=>map.get(r.url)?.clone(),put:async(r,res)=>map.set(r.url,res)}};
  const row={...noticeRow,title:'본 공지'};
  try {
    const order=[];
    globalThis.fetch=async u=>{order.push(String(u).split('/').pop()); return String(u).endsWith('get_public_notice_feed')?Response.json([feedEntry(1),feedEntry(2)]):Response.json([row]);};
    const ok=await home(context('/?notice=school%2F1'));
    const html=await ok.text();
    assert.deepEqual([...order].sort(),['get_public_notice','get_public_notice_feed']);
    assert.equal(ok.headers.get('cache-control'),'public, max-age=300');
    assert.ok(html.includes('제목2')); assert.ok(!html.includes('"/?notice=school%2F1"><span')); assert.equal(map.size,1);
    map.clear();
    globalThis.fetch=async u=>String(u).endsWith('get_public_notice_feed')?new Response('x',{status:500}):Response.json([row]);
    const down=await home(context('/?notice=school%2F1'));
    assert.equal(down.status,200); assert.equal(down.headers.get('cache-control'),'public, max-age=30');
    const downHtml=await down.text(); assert.ok(downHtml.includes('본문')); assert.ok(!downHtml.includes('<nav')); assert.equal(map.size,1);
    map.clear();
    globalThis.fetch=async u=>String(u).endsWith('get_public_notice_feed')?new Promise(()=>{}):Response.json([row]);
    const started=Date.now();
    const slow=await home(context('/?notice=school%2F1'));
    assert.ok(Date.now()-started<1000); assert.equal(slow.status,200); assert.equal(slow.headers.get('cache-control'),'public, max-age=30');
    assert.ok((await slow.text()).includes('본문')); assert.equal(map.size,1);
  } finally { globalThis.fetch=saved.fetch; globalThis.caches=saved.caches; }
});
