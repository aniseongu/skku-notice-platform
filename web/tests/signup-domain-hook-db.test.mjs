import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const denied = { error: { http_code: 403, message: 'signup_domain_not_allowed' } };
const event = (email, provider = 'google') => ({ user: { email, app_metadata: { provider } } });
const invoke = async (payload) => (await db.query(
  'select public.hook_signup_domain($1::jsonb) as result', [JSON.stringify(payload)],
)).rows[0].result;

before(async () => {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create role supabase_auth_admin;
    create role unrelated;
    revoke usage on schema public from public;
    grant usage on schema public to anon, authenticated, service_role, unrelated;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  `);
  const migration = await readFile(new URL('../../supabase/migrations/20270101100000_signup_domain_hook.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
});

after(() => db.close());

test('Google signups with the exact SKKU domain are accepted regardless of domain case', async () => {
  for (const email of ['a@g.skku.edu', 'a+tag@G.SkKu.EDU']) {
    assert.deepEqual(await invoke(event(email)), {}, email);
  }
});

test('empty, malformed, and out-of-domain emails are rejected', async () => {
  for (const email of ['', null, undefined, 'g.skku.edu', '@g.skku.edu', 'a@@g.skku.edu',
    'a@g.skku.edu.evil.com', 'a@x.g.skku.edu', 'a@skku.edu', 'a@g.skku.edu ', 'a@g.skku.edu\n']) {
    assert.deepEqual(await invoke(event(email)), denied, String(email));
  }
});

test('missing users and non-Google or missing providers are rejected', async () => {
  for (const payload of [null, {}, event('a@g.skku.edu', 'email'), event('a@g.skku.edu', null),
    { user: { email: 'a@g.skku.edu' } }, { user: { email: 'a@g.skku.edu', app_metadata: {} } }]) {
    assert.deepEqual(await invoke(payload), denied);
  }
});

test('only the Auth admin role can execute the hook', async () => {
  const payload = event('a@g.skku.edu');
  for (const role of ['anon', 'authenticated', 'service_role', 'unrelated']) {
    await db.exec(`set role ${role}`);
    try {
      await assert.rejects(invoke(payload), /permission denied for function hook_signup_domain/);
    } finally {
      await db.exec('reset role');
    }
  }
  await db.exec('set role supabase_auth_admin');
  try {
    assert.deepEqual(await invoke(payload), {});
  } finally {
    await db.exec('reset role');
  }
});
