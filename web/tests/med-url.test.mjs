import assert from 'node:assert/strict';
import test from 'node:test';
import { allowMedBodyUrl, isMedArticle } from '../src/med-url.ts';
import { safeInboxUrl } from '../src/inbox.ts';
import { boardCollege, boardsForPrograms } from '../src/skku-boards.ts';

const origin = 'https://www.skkumed.ac.kr';
const article = origin + '/community_notice_w.asp?bcode=nt&number=4798';
const image = origin + '/upload/post.png';
const app = 'https://skku-notice-platform.pages.dev';

test('medical body and inbox allow only HTTPS originals and approved raster image paths', () => {
  assert.ok(isMedArticle(article));
  assert.equal(safeInboxUrl(article, app), article);
  assert.ok(allowMedBodyUrl(article, false));
  assert.ok(allowMedBodyUrl(image, true));
  assert.ok(allowMedBodyUrl(origin + '/upload/attached.jpg', true));
  assert.ok(allowMedBodyUrl('https://forms.gle/example', false));
  assert.equal(allowMedBodyUrl(article, true), false);
  assert.equal(allowMedBodyUrl(image, false), false);
  assert.equal(allowMedBodyUrl(image.replace('.png', '.svg'), true), false);
  assert.equal(allowMedBodyUrl(image + '?x=1', true), false);
});

test('medical URLs cannot bypass school wildcard rules in the inbox or body', () => {
  for (const spoof of ['http://www.skkumed.ac.kr', 'https://www.skkumed.ac.kr.evil.com',
    'https://skkumed.ac.kr', 'https://evil.www.skkumed.ac.kr', 'https://user@www.skkumed.ac.kr', 'https://user:pass@www.skkumed.ac.kr',
    'https://www.skkumed.ac.kr@evil.com', 'https://www.skkumed.ac.kr:443', 'https://www.skkumed.ac.kr:8443']) {
    const bad = article.replace(origin, spoof);
    assert.equal(isMedArticle(bad), false, bad);
    assert.equal(safeInboxUrl(bad, app), null, bad);
    assert.equal(allowMedBodyUrl(bad, false), false, bad);
    assert.equal(allowMedBodyUrl(image.replace(origin, spoof), true), false, spoof);
  }
  for (const bad of [article + '&pg=2', article + '#content', article + '&number=4799',
    article.replace('bcode=nt', 'bcode=other'), article.replace('4798', 'abc'),
    article.replace('/community_notice_w.asp', '/a/../community_notice_w.asp'), article + '\n', ' ' + article,
    origin + '/login.asp', origin + '/community_notice.asp',
    origin + '/download.asp?number=4798']) {
    assert.equal(isMedArticle(bad), false, bad);
    assert.equal(safeInboxUrl(bad, app), null, bad);
    assert.equal(allowMedBodyUrl(bad, false), false, bad);
  }
});

test('medical college recommends the notice board once across multiple programs', () => {
  assert.equal(boardCollege('med-notice'), '의과대학');
  assert.deepEqual(boardsForPrograms([
    { college: '의과대학', department: '의학과' },
    { college: '의과대학', department: '의예과' },
  ]), ['skku-notice01', 'med-notice']);
});
