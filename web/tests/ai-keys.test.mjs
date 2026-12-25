import assert from 'node:assert/strict';
import test from 'node:test';
import { aiKeysLead, connectedAiKeys } from '../src/ai-keys.ts';

test('키를 0·1·2·3개 연결했을 때 안내가 달라진다', () => {
  assert.match(aiKeysLead(0), /하나 이상 연결하면/);
  assert.equal(aiKeysLead(1), '');                          // 연결했으면 덧붙이는 말이 없다
  assert.equal(aiKeysLead(2), '');
});

test('연결한 키 개수는 Gemini와 다른 업체를 합치고 끊긴 키는 세지 않는다', () => {
  const key = (provider, disabled = false) => ({ provider, keyHint: 'x', model: 'm', disabled, lastError: null, usedToday: 0 });
  assert.equal(connectedAiKeys({ byok: undefined }), 0);
  assert.equal(connectedAiKeys({ byok: { status: null, ai: { keys: [] } } }), 0);
  assert.equal(connectedAiKeys({ byok: { status: { disabled: false }, ai: { keys: [] } } }), 1);
  assert.equal(connectedAiKeys({ byok: { status: { disabled: false }, ai: { keys: [key('groq')] } } }), 2);
  assert.equal(connectedAiKeys({ byok: { status: { disabled: true }, ai: { keys: [key('groq')] } } }), 1);
  assert.equal(connectedAiKeys({ byok: { status: { disabled: false }, ai: { keys: [key('groq', true)] } } }), 1);
});

import { canRemoveKey } from '../src/ai-keys.ts';
test('any key can be removed because AI keys are optional', () => {
  assert.equal(canRemoveKey({ disabled: false }, 1), true);
  assert.equal(canRemoveKey({ disabled: false }, 2), true);
  assert.equal(canRemoveKey({ disabled: true }, 1), true);
});
