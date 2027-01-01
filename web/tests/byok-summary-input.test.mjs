// 즉석 요약(byok Edge Function)은 비공개 본문과 그림 글자를 두 업체 모두에 그대로 넣는다.
// index.ts를 그대로 불러오고 Supabase 클라이언트와 업체 호출만 바꿔 낀다.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { encryptApiKey, importMasterKey } from '../../supabase/functions/byok/crypto.ts';

const dir = new URL('../../supabase/functions/byok/', import.meta.url);
const MASTER = 'a2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2s';
const BODY = 'PRIVBODY 백엔드 인턴을 뽑습니다.\nPRIVOCR 그림에서 읽은 지원 자격';

test('summarize sends the private body and picture text to Gemini and to Groq', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'byok-'));
  const realFetch = globalThis.fetch;
  try {
    await writeFile(join(temp, 'stub.mjs'), 'export const createClient = () => globalThis.__supabase;\n');
    let source = await readFile(new URL('index.ts', dir), 'utf8');
    source = source.replace(/'jsr:@supabase\/supabase-js@[\d.]+'/, "'./stub.mjs'")
      .replace(/from '\.\/(\w+)\.ts'/g, (_, name) => `from '${new URL(`${name}.ts`, dir).href}'`);
    await writeFile(join(temp, 'index.ts'), source);

    const masterKey = await importMasterKey(MASTER);
    const tables = {};
    const rpcs = [];
    const query = (table) => {
      const chain = new Proxy({}, { get: (_, name) => name === 'then'
        ? (resolve) => resolve({ data: table === 'user_ai_keys' ? tables[table] : tables[table] ?? null, error: null })
        : (row) => {
          // 저장할 때 DB가 문장을 자를 수 있다. 화면에는 저장된 값이 가야 한다.
          if (name === 'upsert' && table === 'user_notice_summaries') tables[table] = { ...row, summary: `저장됨 ${row.summary}` };
          return chain;
        } });
      return chain;
    };
    globalThis.__supabase = {
      from: query,
      rpc: async (name, args) => { rpcs.push([name, args.p_notice_id]); return { data: [{ title: 'Backend internship', body: BODY }], error: null }; },
      auth: { getUser: async () => ({ data: { user: { id: 'user-a' } }, error: null }) },
    };
    let serve;
    globalThis.Deno = { env: { get: (name) => (name === 'BYOK_MASTER_KEY' ? MASTER : 'x') }, serve: (handler) => { serve = handler; } };
    await import(pathToFileURL(join(temp, 'index.ts')).href);

    for (const provider of ['gemini', 'groq']) {
      const sent = [];
      globalThis.fetch = async (url, init) => {
        sent.push([new URL(url).host, init.body]);
        const text = JSON.stringify({ summary: '회사가 인턴을 뽑습니다\n재학생이 지원합니다\n채용 사이트에서 신청합니다', deadline_kind: '없음', deadline_at: '' });
        return Response.json(provider === 'groq' ? { choices: [{ message: { content: text } }] } : { candidates: [{ content: { parts: [{ text }] } }] });
      };
      const scope = provider === 'groq' ? 'user-a:groq' : 'user-a';
      const ciphertext = await encryptApiKey(masterKey, scope, `secret-${provider}-${'x'.repeat(30)}`);
      tables.user_byok_keys = null;
      tables.user_ai_keys = [{ provider, ciphertext, model: null, disabled_at: null, used_on: null, used_today: 0 }];
      const response = await serve(new Request('https://x/byok', { method: 'POST',
        headers: { Origin: 'https://skku-notice-platform.pages.dev', Authorization: 'Bearer good' },
        body: JSON.stringify({ action: 'summarize', noticeId: 'linkareer-intern/1' }) }));
      assert.equal(response.status, 200, provider);
      assert.match(JSON.stringify(await response.json()), /저장됨 /, provider);
      delete tables.user_notice_summaries;
      assert.equal(sent[0][0], provider === 'groq' ? 'api.groq.com' : 'generativelanguage.googleapis.com');
      assert.match(sent[0][1], /PRIVBODY/);
      assert.match(sent[0][1], /PRIVOCR/);
    }
    assert.deepEqual(rpcs.map(([name]) => name), ['notice_text_for_summary', 'notice_text_for_summary']);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.Deno; delete globalThis.__supabase;
    await rm(temp, { recursive: true, force: true });
  }
});
