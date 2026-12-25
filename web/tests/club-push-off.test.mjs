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
