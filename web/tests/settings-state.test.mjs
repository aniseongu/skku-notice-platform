import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// 설정의 저장 상태: 소개 글·프로필 저장은 AI 키 연결 상태와 따로고, 저장 안내는 쪽을 옮기면 사라진다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => { const at = source.indexOf(start); return at < 0 ? '' : source.slice(at, source.indexOf('\n  }', at) + 4); };
const saves = [];
const Controller = new vm.Script(stripTypeScriptTypes(`(class { ${['  async saveProfile(', '  private showSection(', '  openSettingsSection('].map(method).join('\n')} })`)).runInNewContext({
  authClient: {}, storeProfile: () => new Promise((resolve) => saves.push(resolve)),
  history: { pushState() {} }, window: { scrollTo() {} },
});
const make = (extra = {}) => Object.assign(new Controller(), {
  authUserId: 'u', subscriptionsEpoch: 1, byokBusy: false, byokError: '', profileSaving: false, profileMessage: '', profileError: '',
  recordSetting() {}, settingsDepth: () => 1, settingsUrl: () => '?view=settings', ...extra,
});

test('saving the introduction does not lock the AI key rows, and works while a key is connecting', async () => {
  const app = make();
  const first = app.saveProfile({ interests: 'a' });
  assert.equal(app.byokBusy, false);
  assert.equal(app.profileSaving, true);
  saves.shift()();
  await first;
  assert.equal(app.profileMessage, '저장했습니다.');
  const connecting = make({ byokBusy: true });
  const second = connecting.saveProfile({ interests: 'b' });
  assert.equal(saves.length, 1, '키를 연결하는 중에도 저장된다');
  saves.shift()();
  await second;
  assert.equal(connecting.byokBusy, true);
});

test('the saved or failed note does not follow to another settings page', () => {
  const app = make({ settingsSection: 'keys', profileMessage: '저장했습니다.', profileError: 'x' });
  app.openSettingsSection('profile');
  assert.equal(app.settingsSection, 'profile');
  assert.equal(app.profileMessage, '');
  assert.equal(app.profileError, '');
});
