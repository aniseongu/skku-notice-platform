import assert from 'node:assert/strict';
import test from 'node:test';
import { loadPublicBody } from '../src/platform-data.ts';

function clientFor(ocr) {
  const body = { data: { id: 'school/1', body: '본문', body_html: null, attachments: [], images: ['https://www.skku.edu/a.png'], fetched_at: '2026-11-07T00:00:00Z' }, error: null };
  const query = {
    select() { return query; }, eq() { return query; }, limit() { return Promise.resolve(ocr); },
    maybeSingle() { return Promise.resolve(body); },
  };
  return {
    rpc(name) { if (name !== 'get_notice_body') throw new Error('unexpected function'); return query; },
    from(table) { if (table !== 'platform_notice_images') throw new Error('unexpected table'); return query; },
  };
}

test('detail includes only current image OCR and keeps body when OCR is unavailable', async () => {
  const result = await loadPublicBody(clientFor({ data: [
    { image_url: 'https://www.skku.edu/a.png', platform_ocr_cache: { extracted_text: '인식한 글' } },
    { image_url: 'https://www.skku.edu/old.png', platform_ocr_cache: { extracted_text: '오래된 글' } },
  ], error: null }), 'school', '1');
  assert.deepEqual(result.ocr_text, ['인식한 글']);
  assert.equal(result.body, '본문');
  const fallback = await loadPublicBody(clientFor({ data: null, error: new Error('offline') }), 'school', '1');
  assert.deepEqual(fallback.ocr_text, []);
  assert.equal(fallback.body, '본문');
});

test('text and attachments are published before a delayed OCR response, then OCR enriches the same body', async () => {
  let finishOcr;
  const delayed = new Promise(resolve => { finishOcr = resolve; });
  const painted = [];
  let settled = false;
  const pending = loadPublicBody(clientFor(delayed), 'school', '1', undefined, undefined, body => painted.push(body))
    .then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(painted.length, 1, 'body must not wait for OCR');
  assert.equal(painted[0].body, '본문');
  assert.deepEqual(painted[0].images, ['https://www.skku.edu/a.png']);
  assert.deepEqual(painted[0].attachments, []);
  assert.equal(settled, false);
  finishOcr({ data: [{ image_url: 'https://www.skku.edu/a.png', platform_ocr_cache: { extracted_text: '늦게 받은 글' } }], error: null });
  const enriched = await pending;
  assert.deepEqual(enriched.ocr_text, ['늦게 받은 글']);
  assert.equal(enriched.body, painted[0].body);
});

test('an aborted body read never publishes a partial response', async () => {
  const controller = new AbortController(); controller.abort();
  const painted = [];
  await loadPublicBody(clientFor({ data: [], error: null }), 'school', '1', controller.signal, undefined, body => painted.push(body));
  assert.deepEqual(painted, []);
});
