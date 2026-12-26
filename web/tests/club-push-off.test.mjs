import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// 설정에서 이 기기 알림을 끈 기록. 컨트롤러에서 해당 메서드만 잘라 낸다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4);
const store = new Map();
const Controller = new vm.Script(stripTypeScriptTypes(`(class { ${method('  async disablePush(')} })`)).runInNewContext({
  authClient: {}, localStorage: {}, disableDevicePush: async () => true,
  remember: (key, value) => { if (value !== undefined) store.set(key, value); return store.get(key) ?? null; },
});

test('스스로 끈 기기는 기록해 둔다', async () => {
  const app = Object.assign(new Controller(), { authUserId: 'u', subscriptionsEpoch: 1, pushStatus: 'on', pushRegistration: {}, pushError: '',
    isCurrentAccount: () => true, setCheckedPush() {} });
  await app.disablePush();
  assert.equal(store.get('push-off'), '1');
});

test('알림을 끈 표시는 계정마다 따로이고, 예전 기기 공통 값은 읽지 않는다', () => {
  const items = new Map([['push-off', '1']]);
  const storage = { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
  let owner = 'a';
  const start = source.indexOf('export function remember(');
  const remember = new vm.Script(`(${stripTypeScriptTypes(source.slice(start, source.indexOf('\n}', start) + 2)).replace('export ', '')})`)
    .runInNewContext({ localStorage: storage, localKey: (key) => `${owner}:${key}` });
  assert.equal(remember('push-off'), null);
  remember('push-off', '1');
  owner = 'b';
  assert.equal(remember('push-off'), null);
});
