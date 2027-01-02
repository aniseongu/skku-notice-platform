import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { renderPublicContent } from '../functions/seo.ts';

// 브라우저는 CSP script-src에 해시가 등록되지 않은 인라인 스크립트를 실행하지 않는다(2026-12-09: 새로고침 때 서버 본문 숨김 스크립트가
// 해시 누락으로 운영에서 막혀 있었다). 서버가 만드는 모든 인라인 스크립트(JSON-LD 같은 데이터 블록 제외)가 _headers에 등록돼 있어야 한다.
const INDEX = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const HEADERS = await readFile(new URL('../public/_headers', import.meta.url), 'utf8');
const sha = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const csp = HEADERS.match(/Content-Security-Policy: (.*)/)[1];
const scriptSrc = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src'));
const inlineScripts = (html) => [...html.matchAll(/<script(?![^>]*\b(?:src|type)=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

for (const [name, html] of [
  ['index.html', INDEX],
  ['home', renderPublicContent(INDEX)],
  ['notice', renderPublicContent(INDEX, { title: '공지', source_name: '학과', deadline: null, posted_on: '2026-11-27', body: '본문', url: 'https://www.skku.edu/x' }, 'school/1')],
]) {
  test(`every inline script of ${name} is allowed by the CSP hash list`, () => {
    const scripts = inlineScripts(html).filter((s) => s.trim());
    assert.ok(scripts.length > 0);
    for (const script of scripts) assert.ok(scriptSrc.includes(sha(script)), `missing CSP hash ${sha(script)} for: ${script.slice(0, 60)}`);
  });
}

// 창구(OCI)를 쓰는 동안 사진 올리기(connect)와 서명 주소 그림(img)이 막히지 않아야 한다.
test('the CSP allows uploads to and images from the self-hosted gateway', () => {
  const directive = (name) => csp.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name} `)).split(' ');
  assert.ok(directive('connect-src').includes('https://skku-notice-db.asw3521.workers.dev'));
  assert.ok(directive('img-src').includes('https:'));
});
