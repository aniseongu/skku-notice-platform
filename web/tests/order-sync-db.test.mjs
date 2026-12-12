import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const a = '00000000-0000-0000-0000-000000000001';
const b = '00000000-0000-0000-0000-000000000002';
const c = '00000000-0000-0000-0000-000000000003';
const migration = '20261212100000_order_sync.sql';

test('order synchronization database contract', async (t) => {
  const db = new PGlite();
  const run = async (name) => db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
  const rpc = async (kind, order, expected = null) => (await db.query(`
    select applied, order_value, order_updated_at::text
    from public.sync_preference_order($1, $2::text[], $3::timestamptz)`, [kind, order, expected])).rows[0];
  // Read timestamps as exact text: JS Date would truncate PostgreSQL microseconds.
  const read = async (kind) => (await db.query(`select ${kind}_order as order_value,
    ${kind}_order_updated_at::text as order_updated_at from public.user_preferences where user_id = $1`, [a])).rows[0];
  const legacy = async (kind, order) => db.query(`
    insert into public.user_preferences(user_id, ${kind}_order) values ($1, $2::text[])
    on conflict (user_id) do update set ${kind}_order = excluded.${kind}_order`, [a, order]);
  const ownerCase = async (name, fn) => t.test(name, async () => {
    await db.exec(`reset role; truncate public.user_preferences;
      insert into public.user_preferences(user_id, board_order, saved_order)
        values ('${b}', array['private-board'], array['private-saved']);
      set role authenticated; set request.jwt.claim.sub = '${a}';`);
    await fn();
  });

  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated;
      insert into auth.users values ('${a}'), ('${b}'), ('${c}');`);
    await run('20261107060000_user_preferences.sql');
    await run('20261109090000_user_board_order.sql');
    await run('20261120100000_saved_order.sql');
    await db.exec(`insert into public.user_preferences(user_id, board_order, saved_order)
        values ('${b}', array['b2','b1'], array['n2','n1']);
      insert into public.user_preferences(user_id) values ('${c}');`);

    await t.test('migration preserves all existing arrays and unknown edit times; reapplication is safe', async () => {
      const snapshot = async () => (await db.query(`select user_id, board_order, saved_order,
        board_order_updated_at::text, saved_order_updated_at::text from public.user_preferences order by user_id`)).rows;
      await run(migration);
      const first = await snapshot();
      assert.deepEqual(first, [
        { user_id: b, board_order: ['b2', 'b1'], saved_order: ['n2', 'n1'], board_order_updated_at: null, saved_order_updated_at: null },
        { user_id: c, board_order: [], saved_order: [], board_order_updated_at: null, saved_order_updated_at: null },
      ]);
      await run(migration);
      assert.deepEqual(await snapshot(), first);
      // Reapplication also preserves versions generated after the first run.
      await db.exec(`update public.user_preferences set saved_order = '{}' where user_id = '${b}'`);
      const edited = await snapshot();
      assert.notEqual(edited[0].saved_order_updated_at, null);
      await run(migration);
      assert.deepEqual(await snapshot(), edited);
    });

    for (const kind of ['board', 'saved']) {
      await ownerCase(`${kind}: owner-only direct reads/writes and RPC; other users cannot read, write or delete`, async () => {
        await legacy(kind, ['own']);
        assert.deepEqual((await read(kind)).order_value, ['own']);
        assert.equal((await db.query(`select * from public.user_preferences where user_id = '${b}'`)).rows.length, 0);
        assert.equal((await db.query(`update public.user_preferences set ${kind}_order = '{}' where user_id = '${b}' returning user_id`)).rows.length, 0);
        assert.equal((await db.query(`delete from public.user_preferences where user_id = '${b}' returning user_id`)).rows.length, 0);
        await assert.rejects(db.exec(`insert into public.user_preferences(user_id, ${kind}_order) values ('${b}', '{}')`), /row-level security/);
        await assert.rejects(db.exec(`update public.user_preferences set user_id = '${c}' where user_id = '${a}'`), /row-level security/);
        assert.equal((await rpc(kind, ['rpc-own'], (await read(kind)).order_updated_at)).applied, true);
        await db.exec('reset role');
        const other = (await db.query(`select ${kind}_order from public.user_preferences where user_id = '${b}'`)).rows[0];
        assert.deepEqual(other[`${kind}_order`], [`private-${kind}`]);
      });

      await ownerCase(`${kind}: null is unconfigured; explicit empty order stays empty, including no-op writes`, async () => {
        await db.exec(`insert into public.user_preferences(user_id) values ('${a}')`);
        assert.deepEqual(await read(kind), { order_value: null, order_updated_at: null });
        const cleared = await rpc(kind, []);
        assert.equal(cleared.applied, true);
        assert.deepEqual(cleared.order_value, []);
        assert.notEqual(cleared.order_updated_at, null);
        assert.deepEqual(await read(kind), { order_value: [], order_updated_at: cleared.order_updated_at });
        assert.deepEqual(await rpc(kind, [], cleared.order_updated_at), cleared);
        assert.deepEqual(await read(kind === 'board' ? 'saved' : 'board'), { order_value: null, order_updated_at: null });
      });

      await ownerCase(`${kind}: a delayed write cannot resurrect an order cleared on another device`, async () => {
        const initial = await rpc(kind, ['old']);
        const cleared = await rpc(kind, [], initial.order_updated_at);
        assert.equal(cleared.applied, true);
        assert.notEqual(cleared.order_updated_at, initial.order_updated_at);
        const conflict = { applied: false, order_value: [], order_updated_at: cleared.order_updated_at };
        assert.deepEqual(await rpc(kind, ['old', 'late'], initial.order_updated_at), conflict);
        assert.deepEqual(await rpc(kind, ['first-import'], null), conflict);
        assert.deepEqual(await read(kind), { order_value: [], order_updated_at: cleared.order_updated_at });
      });

      await ownerCase(`${kind}: reverting to a previous array does not make its old token valid again`, async () => {
        const first = await rpc(kind, ['same']);
        const cleared = await rpc(kind, [], first.order_updated_at);
        const reverted = await rpc(kind, ['same'], cleared.order_updated_at);
        assert.equal(reverted.applied, true);
        assert.notEqual(reverted.order_updated_at, first.order_updated_at);
        assert.deepEqual(await rpc(kind, ['late'], first.order_updated_at), {
          applied: false, order_value: ['same'], order_updated_at: reverted.order_updated_at,
        });
      });

      await ownerCase(`${kind}: legacy upserts need no new fields and invalidate new-client tokens`, async () => {
        const first = await rpc(kind, ['first']);
        await legacy(kind, []);
        const current = await read(kind);
        assert.deepEqual(current.order_value, []);
        assert.notEqual(current.order_updated_at, first.order_updated_at);
        assert.equal((await rpc(kind, ['stale'], first.order_updated_at)).applied, false);
        await legacy(kind, []);
        assert.deepEqual(await read(kind), current);
        // Legacy writes have no expected token: compatibility necessarily allows
        // last-arrival wins for them. Only RPC clients get stale-write rejection.
        await legacy(kind, ['legacy']);
        assert.deepEqual((await read(kind)).order_value, ['legacy']);
      });

      await ownerCase(`${kind}: existing array count and byte limits apply to RPC and legacy writes`, async () => {
        await assert.rejects(rpc(kind, Array(201).fill('x')), /check constraint/);
        await assert.rejects(legacy(kind, Array(201).fill('x')), /check constraint/);
        await assert.rejects(rpc(kind, Array(150).fill('x'.repeat(100))), /check constraint/);
        await assert.rejects(legacy(kind, Array(150).fill('x'.repeat(100))), /check constraint/);
        // Each failing RPC rolls its attempted row creation back as well.
        assert.equal(await read(kind), undefined);
      });
    }

    await ownerCase('order versions are independent and keyword upserts preserve both orders and tokens', async () => {
      const board = await rpc('board', ['b']);
      const saved = await rpc('saved', ['s']);
      await db.exec(`insert into public.user_preferences(user_id, keywords) values ('${a}', array['word'])
        on conflict (user_id) do update set keywords = excluded.keywords`);
      assert.deepEqual(await read('board'), { order_value: ['b'], order_updated_at: board.order_updated_at });
      assert.deepEqual(await read('saved'), { order_value: ['s'], order_updated_at: saved.order_updated_at });
      assert.equal((await rpc('board', [], board.order_updated_at)).applied, true);
      assert.equal((await rpc('saved', [], saved.order_updated_at)).applied, true);
    });

    await ownerCase('timestamps cannot be forged; versions increase even with a clock/token ahead of now', async () => {
      await db.exec(`insert into public.user_preferences(user_id, board_order, board_order_updated_at, saved_order_updated_at)
        values ('${a}', array['first'], '2100-01-01', '2100-01-01')`);
      const first = await read('board');
      assert.ok(first.order_updated_at.startsWith('20'));
      assert.equal((await read('saved')).order_updated_at, null);
      await db.exec(`update public.user_preferences set board_order_updated_at = '2100-01-01', saved_order_updated_at = '2100-01-01'`);
      assert.deepEqual(await read('board'), first);
      assert.equal((await read('saved')).order_updated_at, null);
      // Simulate a server clock moving backwards, without letting a client forge a token.
      await db.exec(`reset role; alter table public.user_preferences disable trigger stamp_preference_order;
        update public.user_preferences set board_order_updated_at = '2100-01-01' where user_id = '${a}';
        alter table public.user_preferences enable trigger stamp_preference_order;
        set role authenticated;`);
      const future = (await read('board')).order_updated_at;
      const changed = await rpc('board', [], future);
      assert.equal(changed.applied, true);
      assert.notEqual(changed.order_updated_at, future);
      assert.equal((await db.query(`select $1::timestamptz > $2::timestamptz as increasing`, [changed.order_updated_at, future])).rows[0].increasing, true);
    });

    await ownerCase('anon has no table/RPC access; authenticated without a user is rejected; invalid calls write nothing', async () => {
      await assert.rejects(rpc('bogus', []), /Invalid order kind/);
      await assert.rejects(rpc(null, []), /Invalid order kind/);
      await assert.rejects(rpc('board', null), /Use an empty array/);
      await assert.rejects(rpc('saved', null), /Use an empty array/);
      assert.equal(await read('board'), undefined);
      await db.exec(`set request.jwt.claim.sub = ''`);
      await assert.rejects(rpc('board', []), /Authentication required/);
      await db.exec(`reset role; set role anon; set request.jwt.claim.sub = '${a}'`);
      for (const sql of [
        'select * from public.user_preferences',
        `insert into public.user_preferences(user_id) values ('${a}')`,
        `update public.user_preferences set board_order = '{}'`,
        'delete from public.user_preferences',
        `select * from public.sync_preference_order('board', '{}', null)`,
      ]) await assert.rejects(db.exec(sql), /permission denied/);
    });

    await ownerCase('RPC/trigger use invoker privileges, fixed paths and explicit grants; table RLS stays enabled', async () => {
      await db.exec('reset role');
      const functions = (await db.query(`select p.proname, p.prosecdef, p.proconfig,
          has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
          has_function_privilege('authenticated', p.oid, 'EXECUTE') as owner_execute
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('sync_preference_order', 'stamp_preference_order')
        order by p.proname`)).rows;
      assert.equal(functions.length, 2);
      for (const fn of functions) {
        assert.equal(fn.prosecdef, false);
        assert.deepEqual(fn.proconfig, ['search_path=""']);
        assert.equal(fn.anon_execute, false);
        assert.equal(fn.owner_execute, fn.proname === 'sync_preference_order');
      }
      assert.equal((await db.query(`select relrowsecurity from pg_class where oid = 'public.user_preferences'::regclass`)).rows[0].relrowsecurity, true);
      assert.equal((await db.query(`select count(*)::int as count from pg_policy where polrelid = 'public.user_preferences'::regclass`)).rows[0].count, 4);
    });
  } finally {
    await db.close();
  }
});
