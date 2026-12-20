import assert from 'node:assert/strict';
import test from 'node:test';
import { allowStartupBodyUrl, isStartupArticle } from '../src/startup-url.ts';

const article = 'https://skkustartup.kr/notice_s/55518';
const poster = 'https://skkustartup-s3.s3.ap-northeast-2.amazonaws.com/files/attach/images/19256/post.png';

test('창업지원단 본문은 원문 링크와 지정 경로의 S3 이미지를 허용한다', () => {
  assert.ok(isStartupArticle(article));
  assert.ok(allowStartupBodyUrl(article, false));
  assert.ok(allowStartupBodyUrl(poster, true));
  assert.ok(allowStartupBodyUrl('https://www.skku.edu/notice.do', false));
  assert.ok(!allowStartupBodyUrl(article, true));
  assert.ok(!allowStartupBodyUrl(poster, false));

  for (const url of [article.replace('https:', 'http:'), article.replace('.kr/', '.kr:443/'),
    article.replace('.kr/', '.kr.evil.skku.edu/'), article.replace('://', '://user@'),
    article.replace('/notice_s/', '/news/'), article + '?page=2', article + '#top', article + '\n']) {
    assert.ok(!isStartupArticle(url), url);
    assert.ok(!allowStartupBodyUrl(url, false), url);
  }
  for (const url of [poster.replace('/attach/', '/public/'), poster.replace('/images/', '/%2e%2e/'),
    poster.replace('.com/', '.com.evil.example/'), poster.replace('.com/', '.com:443/'), poster + '?x=1']) {
    assert.ok(!allowStartupBodyUrl(url, true), url);
  }
});
