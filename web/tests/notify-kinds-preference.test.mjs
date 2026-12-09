import test from 'node:test';
import assert from 'node:assert/strict';
import { loadNotifyKindsPreference, saveNotifyKindPreference } from '../src/preferences.ts';

const reader = (result) => ({ from: (table) => { assert.equal(table, 'user_preferences'); return { select: (cols) => { assert.equal(cols, 'notify_school_notices, notify_coop_notices, notify_intern_notices'); return { eq: (col, id) => { assert.deepEqual([col, id], ['user_id', 'u1']); return { maybeSingle: async () => result }; } }; } }; } });

test('notify kinds default to all on, read each column, and hide on a missing column', async () => {
  const on = { school: true, coop: true, intern: true };
  assert.deepEqual(await loadNotifyKindsPreference(reader({ data: null, error: null }), 'u1'), on);
  assert.deepEqual(await loadNotifyKindsPreference(reader({ data: { notify_school_notices: null }, error: null }), 'u1'), on);
  assert.deepEqual(await loadNotifyKindsPreference(reader({ data: { notify_school_notices: false, notify_coop_notices: true, notify_intern_notices: false }, error: null }), 'u1'),
    { school: false, coop: true, intern: false });
  assert.equal(await loadNotifyKindsPreference(reader({ data: null, error: { code: '42703' } }), 'u1'), null);
  await assert.rejects(loadNotifyKindsPreference(reader({ data: null, error: { code: '500' } }), 'u1'));
});

test('saving writes one column of the caller own row and throws on failure', async () => {
  const seen = [];
  const writer = (error) => ({ from: () => ({ upsert: async (row, options) => { seen.push([row, options]); return { error }; } }) });
  await saveNotifyKindPreference(writer(null), 'u1', 'coop', false);
  await saveNotifyKindPreference(writer(null), 'u1', 'intern', true);
  await saveNotifyKindPreference(writer(null), 'u1', 'school', false);
  assert.deepEqual(seen, [
    [{ user_id: 'u1', notify_coop_notices: false }, { onConflict: 'user_id' }],
    [{ user_id: 'u1', notify_intern_notices: true }, { onConflict: 'user_id' }],
    [{ user_id: 'u1', notify_school_notices: false }, { onConflict: 'user_id' }],
  ]);
  await assert.rejects(saveNotifyKindPreference(writer({ message: 'x' }), 'u1', 'school', true));
});
