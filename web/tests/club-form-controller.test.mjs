import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// 올리기 창을 닫은 뒤에 서버 응답이 와도 알리고 목록을 받는다. 컨트롤러에서 해당 메서드만 잘라 낸다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4);
let answer;
// 올린 뒤에는 목록 위의 올리기 안내를 다시 보이지 않게 적어 둔다.
const remembered = [];
const Controller = new vm.Script(stripTypeScriptTypes(`(class { ${['  async submitClub(', '  finishClubForm(', '  private hideClubForm(', '  private async showPostedClub(', '  async uploadClubPhotos('].map(method).join('\n')} })`)).runInNewContext({
  authClient: { rpc: () => new Promise((resolve) => { answer = resolve; }) },
  remember: (key, value) => remembered.push(`${key}=${value}`),
  clubDeadlineIso: () => null, clubErrorMessage: () => 'x', clubTitle: () => '제목',
  loadSavedNoticeDetails: async (_client, ids) => ids.map((id) => ({ id })),
  uploadClubPhotos: async (_client, _id, photos, alive) => { alive(); photos[0].done = true; return { failed: 0 }; },
});
const form = { name: 'a', category: 'central', alwaysOpen: true, applyUrl: '', instagramUrl: '', body: '본문', title: null };
function make() {
  const said = [];
  const app = Object.assign(new Controller(), {
    said, refreshed: 0, authUserId: 'u', subscriptionsEpoch: 1, clubFormOpen: true, clubPosted: '', clubFormBack: { current: null }, clubFormEntry: { close() {} }, notices: [], opened: [], clubEditing: null, clubPosts: { status: 'idle', rows: [] }, clubMine: new Set(), bodies: new Map([['n', 1]]),
    isCurrentAccount: () => true, showToast: (text) => said.push(text), requestUpdate() {},
  });
  app.refresh = () => { app.refreshed++; };
  app.resumeDeepLink = function () { this.opened.push(this.deepId); };
  return app;
}

test('closing the sheet while posting still tells the post went up', async () => {
  for (const hasPhotos of [false, true]) {
    const app = make();
    const pending = app.submitClub(form, hasPhotos);
    app.finishClubForm(false); // 닫기
    answer({ data: 'n', error: null });
    await pending;
    assert.deepEqual(app.said, [hasPhotos ? '글은 보냈습니다. 사진은 다 올라가지 않았습니다' : '올렸습니다']);
    assert.equal(app.refreshed, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...app.opened], ['n']); // 올린 글의 상세를 연다
  }
});

test('a post sent to review is not opened', async () => {
  const app = make();
  const pending = app.submitClub(form, false);
  answer({ data: 'review/1', error: null });
  await pending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(app.said, ['올렸습니다. 확인한 뒤에 보입니다']);
  assert.equal(app.opened.length, 0);
  assert.equal(app.refreshed, 0);
  assert.equal(app.clubMine.size, 0);
});

test('a photo attached just before closing drops the cached body', async () => {
  const app = make();
  await app.uploadClubPhotos('n', [{}], () => false);
  assert.equal(app.bodies.has('n'), false);
});
