import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { chromium } from '@playwright/test';

// CI installs Chromium after the Node suite. Keep the non-browser auth and DB tests unconditional.
const browserTest = existsSync(chromium.executablePath()) ? test : test.skip;

browserTest('real DOM rewrites only mirrored image/link attributes, including escaped query strings', async () => {
  const source = stripTypeScriptTypes(await readFile(new URL('../src/login-media.ts', import.meta.url), 'utf8'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    // No source or signed URL in this DOM test can reach the network.
    await page.route('**/*', (route) => route.abort());
    const result = await page.evaluate(async (source) => {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const { mediaHtml } = await import(url);
      URL.revokeObjectURL(url);
      const original = 'https://sce.skku.edu/a?x=1&y=2';
      const signed = 'https://storage.example/signed?token=fake&download=a.pdf';
      const input = `<p>${original}</p><img src="https://sce.skku.edu/a?x=1&amp;y=2" alt="poster"><a href="https://sce.skku.edu/a?x=1&amp;y=2">file</a><img src="https://sce.skku.edu/missing">`;
      const output = mediaHtml(input, { [original]: signed });
      const dom = new DOMParser().parseFromString(output, 'text/html');
      return {
        image: dom.querySelector('img').getAttribute('src'),
        link: dom.querySelector('a').getAttribute('href'),
        text: dom.querySelector('p').textContent,
        alt: dom.querySelector('img').getAttribute('alt'),
        fallback: dom.querySelectorAll('img')[1].getAttribute('src'),
        unchanged: mediaHtml(input, {}) === input,
      };
    }, source);
    assert.deepEqual(result, {
      image: 'https://storage.example/signed?token=fake&download=a.pdf',
      link: 'https://storage.example/signed?token=fake&download=a.pdf',
      text: 'https://sce.skku.edu/a?x=1&y=2', alt: 'poster',
      fallback: 'https://sce.skku.edu/missing', unchanged: true,
    });
  } finally { await browser.close(); }
});

browserTest('notice detail uses signed media, preserves missing links and clears on logout', async () => {
  const { build } = await import('vite');
  const bundle = await build({
    configFile: false, define: { 'process.env.NODE_ENV': JSON.stringify('production') }, envFile: false, logLevel: 'silent',
    plugins: [{
      name: 'mock-auth', enforce: 'pre',
      resolveId(id) { if (id === './auth') return '\0fake-auth'; },
      load(id) { if (id === '\0fake-auth') return 'export const authClient = window.fakeClient'; },
    }],
    build: { write: false, lib: { entry: 'src/notice-detail.tsx', formats: ['iife'], name: 'Detail' } },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.request().resourceType() === 'image'
      ? route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' })
      : route.abort());
    await page.evaluate(() => {
      const session = { user: { id: 'a' } };
      const rows = ['image', 'file'].map((kind, i) => ({
        kind, source_url: 'https://school.example/' + kind, file_name: 'a.pdf',
        storage_path: 'a'.repeat(32) + (i ? '.pdf' : '.png'),
      }));
      window.fakeClient = {
        auth: {
          getSession: async () => ({ data: { session } }),
          onAuthStateChange(fn) {
            window.logout = () => fn('SIGNED_OUT', null);
            return { data: { subscription: { unsubscribe() {} } } };
          },
        },
        from: () => ({ select: () => ({ eq: async () => ({ data: rows }) }) }),
        storage: { from: () => ({ createSignedUrl: async path => ({ data: { signedUrl: 'https://storage.example/' + path } }) }) },
      };
    });
    await page.addScriptTag({ content: bundle[0].output[0].code });
    await page.evaluate(() => {
      const detail = document.createElement('notice-detail-screen');
      document.body.append(detail);
      detail.model = {
        notice: { id: 'semi-notice/1', source_id: 'semi-notice', title: 'Test', posted_on: '2026-12-14' },
        interests: [], loginOnly: true, today: '2026-12-14', source: 'Test',
        body: { body: 'Test', images: ['https://school.example/image'], attachments: [
          { name: 'a.pdf', url: 'https://school.example/file' }, { name: 'b.pdf', url: 'https://school.example/missing' },
        ] },
      };
    });
    await page.locator('.file[href^="https://storage.example/"]').waitFor({ timeout: 4000 });
    assert.equal(await page.getByRole('link', { name: /a\.pdf.*파일 받기/ }).count(), 1);
    assert.equal(await page.locator('.attachments a.file svg[aria-hidden="true"]').count(), 2);
    assert.equal(await page.locator('section[aria-labelledby="sec-files"] p').count(), 0);
    assert.match(await page.locator('.file').first().getAttribute('href'), /^https:\/\/storage\.example\//);
    assert.equal(await page.locator('.file').last().getAttribute('href'), 'https://school.example/missing');
    assert.match(await page.locator('img').getAttribute('src'), /^https:\/\/storage\.example\//);
    assert.equal(await page.getByText('원문과 첨부는 학교 계정으로 로그인해야 열립니다').count(), 0);
    await page.evaluate(() => window.logout());
    await page.getByText('원문과 첨부는 학교 계정으로 로그인해야 열립니다').waitFor({ timeout: 4000 });
    assert.equal(await page.locator('section[aria-labelledby="sec-files"] p').count(), 0);
    assert.equal(await page.locator('.file').first().getAttribute('href'), 'https://school.example/file');
    assert.equal(await page.locator('img').getAttribute('src'), 'https://school.example/image');
  } finally { await browser.close(); }
});

browserTest('club posts never leave an unmapped original image address in the body', async () => {
  const source = stripTypeScriptTypes(await readFile(new URL('../src/login-media.ts', import.meta.url), 'utf8'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('**/*', (route) => route.abort());
    const result = await page.evaluate(async (source) => {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const { mediaHtml } = await import(url);
      const input = '<p>글</p><img src="https://cf-ea.everytime.kr/a.jpg">';
      const note = { className: 'image-missing', text: '없음' };
      return {
        waiting: mediaHtml(input, {}, { pending: true, ...note }),
        missing: mediaHtml(input, {}, { pending: false, ...note }),
        mapped: mediaHtml(input, { 'https://cf-ea.everytime.kr/a.jpg': 'https://storage.example/s' }, { pending: false, ...note }),
      };
    }, source);
    assert.equal(result.waiting, '<p>글</p>');
    assert.equal(result.missing, '<p>글</p><span class="image-missing">없음</span>');
    assert.equal(result.mapped, '<p>글</p><img src="https://storage.example/s">');
  } finally { await browser.close(); }
});
