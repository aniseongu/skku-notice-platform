import test from 'node:test';
import assert from 'node:assert/strict';
import { loadQuestionRepliesPreference, saveQuestionRepliesPreference } from '../src/preferences.ts';

const reader = (result) => ({ from: (table) => { assert.equal(table, 'user_preferences'); return { select: (cols) => { assert.equal(cols, 'notify_question_replies'); return { eq: (col, id) => { assert.deepEqual([col, id], ['user_id', 'u1']); return { maybeSingle: async () => result }; } }; } }; } });

test('the question-reply preference defaults to on when there is no row or a non-boolean', async () => {
  assert.equal(await loadQuestionRepliesPreference(reader({ data: null, error: null }), 'u1'), true);
  assert.equal(await loadQuestionRepliesPreference(reader({ data: { notify_question_replies: null }, error: null }), 'u1'), true);
  assert.equal(await loadQuestionRepliesPreference(reader({ data: { notify_question_replies: false }, error: null }), 'u1'), false);
});

test('a missing column hides the switch (null) but other errors are thrown', async () => {
  assert.equal(await loadQuestionRepliesPreference(reader({ data: null, error: { code: '42703' } }), 'u1'), null);
  await assert.rejects(loadQuestionRepliesPreference(reader({ data: null, error: { code: '500' } }), 'u1'));
});

test('saving writes only the caller own row and throws on failure', async () => {
  const seen = [];
  const writer = (error) => ({ from: () => ({ upsert: async (row, options) => { seen.push([row, options]); return { error }; } }) });
  await saveQuestionRepliesPreference(writer(null), 'u1', false);
  assert.deepEqual(seen, [[{ user_id: 'u1', notify_question_replies: false }, { onConflict: 'user_id' }]]);
  await assert.rejects(saveQuestionRepliesPreference(writer({ message: 'x' }), 'u1', true));
});

import { loadTeamActivityPreference, saveTeamActivityPreference } from '../src/preferences.ts';
const teamReader = (result) => ({ from: (table) => { assert.equal(table, 'user_preferences'); return { select: (cols) => { assert.equal(cols, 'notify_team_activity'); return { eq: () => ({ maybeSingle: async () => result }) }; } }; } });

test('the team-activity preference defaults to on, hides on a missing column, and throws on other errors', async () => {
  assert.equal(await loadTeamActivityPreference(teamReader({ data: null, error: null }), 'u1'), true);
  assert.equal(await loadTeamActivityPreference(teamReader({ data: { notify_team_activity: null }, error: null }), 'u1'), true);
  assert.equal(await loadTeamActivityPreference(teamReader({ data: { notify_team_activity: false }, error: null }), 'u1'), false);
  assert.equal(await loadTeamActivityPreference(teamReader({ data: null, error: { code: '42703' } }), 'u1'), null);
  await assert.rejects(loadTeamActivityPreference(teamReader({ data: null, error: { code: '500' } }), 'u1'));
});

test('saving the team-activity preference writes only the caller own row', async () => {
  const seen = [];
  const writer = (error) => ({ from: () => ({ upsert: async (row, options) => { seen.push([row, options]); return { error }; } }) });
  await saveTeamActivityPreference(writer(null), 'u1', false);
  assert.deepEqual(seen, [[{ user_id: 'u1', notify_team_activity: false }, { onConflict: 'user_id' }]]);
  await assert.rejects(saveTeamActivityPreference(writer({ message: 'x' }), 'u1', true));
});
