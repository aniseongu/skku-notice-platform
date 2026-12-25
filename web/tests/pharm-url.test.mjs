import assert from 'node:assert/strict';
import test from 'node:test';
import { allowPharmBodyUrl, isPharmArticle } from '../src/pharm-url.ts';
import { safeInboxUrl } from '../src/inbox.ts';
import { boardCollege, boardsForPrograms } from '../src/skku-boards.ts';

const origin = 'https://pharm.skku.edu';
const article = origin + '/bbs/board.php?bo_table=notice&wr_id=2835';
const image = origin + '/data/editor/2612/post.png';
const app = 'https://skku-notice-platform.pages.dev';

test('pharmacy body and inbox allow only HTTPS originals and approved raster image paths', () => {
  assert.ok(isPharmArticle(article));
  assert.equal(safeInboxUrl(article, app), article);
  assert.ok(allowPharmBodyUrl(article, false));
  assert.ok(allowPharmBodyUrl(image, true));
  assert.ok(allowPharmBodyUrl(origin + '/data/file/notice/attached.jpg', true));
  assert.ok(allowPharmBodyUrl('https://forms.gle/example', false));
  assert.equal(allowPharmBodyUrl(article, true), false);
  assert.equal(allowPharmBodyUrl(image, false), false);
  assert.equal(allowPharmBodyUrl(image.replace('.png', '.svg'), true), false);
  assert.equal(allowPharmBodyUrl(image.replace('/editor/2612/', '/file/news/'), true), false);
  assert.equal(allowPharmBodyUrl(image + '?x=1', true), false);
});

test('pharmacy URLs cannot bypass school wildcard rules in the inbox or body', () => {
  for (const spoof of ['http://pharm.skku.edu', 'https://pharm.skku.edu.evil.com',
    'https://evil.pharm.skku.edu', 'https://user@pharm.skku.edu', 'https://user:pass@pharm.skku.edu',
    'https://pharm.skku.edu@evil.com', 'https://pharm.skku.edu:443', 'https://pharm.skku.edu:8443']) {
    const bad = article.replace(origin, spoof);
    assert.equal(isPharmArticle(bad), false, bad);
    assert.equal(safeInboxUrl(bad, app), null, bad);
    assert.equal(allowPharmBodyUrl(bad, false), false, bad);
    assert.equal(allowPharmBodyUrl(image.replace(origin, spoof), true), false, spoof);
  }
  for (const bad of [article + '&page=2', article + '#content', article + '&wr_id=2836',
    article.replace('bo_table=notice', 'bo_table=news'), article.replace('2835', 'abc'),
    article.replace('/bbs/board.php', '/bbs/../bbs/board.php'), article + '\n', ' ' + article,
    origin + '/bbs/login.php', origin + '/bbs/board.php?bo_table=notice',
    origin + '/bbs/download.php?bo_table=notice&wr_id=2835&no=0']) {
    assert.equal(isPharmArticle(bad), false, bad);
    assert.equal(safeInboxUrl(bad, app), null, bad);
    assert.equal(allowPharmBodyUrl(bad, false), false, bad);
  }
});

test('pharmacy college recommends the notice board once across multiple programs', () => {
  assert.equal(boardCollege('pharm-notice'), '약학대학');
  assert.deepEqual(boardsForPrograms([
    { college: '약학대학', department: '약학과' },
    { college: '약학대학', department: '바이오신약·규제과학과' },
  ]), ['skku-notice01', 'pharm-notice', 'bioconv-notice']);
});
