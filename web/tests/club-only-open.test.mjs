import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// 올린 글이 있는 사람에게 올리기 창이 저절로 열리면 안 된다. 컨트롤러에서 해당 메서드만 잘라 낸다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => { const at = source.indexOf(start); return at < 0 ? '' : source.slice(at, source.indexOf('\n  }', at) + 4); };
const answers = [];
const Controller = new vm.Script(stripTypeScriptTypes(`(class { ${['  loadClubPosts(', '  async loadClubPosts(', '  private async fetchClubPosts(', '  private enterClubOnly('].map(method).join('\n')} })`)).runInNewContext({
  authClient: { rpc: () => new Promise((resolve) => answers.push(resolve)) },
  writeClubHome: () => {}, myPostFromRow: (row) => row,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function run(replies) {
  answers.length = 0;
  const app = Object.assign(new Controller(), {
    authUserId: 'u', subscriptionsEpoch: 1, clubPosts: { status: 'idle', rows: [] }, clubPostsSeq: 0, opened: 0,
    isCurrentAccount: () => true, openClubForm() { this.opened++; }, requestUpdate() {},
  });
  app.enterClubOnly('u', true);
  void app.loadClubPosts(); // "내가 올린 글"이 다시 읽어 앞 요청을 밀어낸다.
  answers[0]({ data: replies[0], error: null });
  await tick();
  assert.equal(app.opened, 0, '최신 요청이 끝나기 전에는 열지 않는다');
  answers[1](replies[1]);
  await tick();
  return app.opened;
}

test('a superseded first load does not open the form when the latest one finds posts', async () => {
  assert.equal(await run([[{ ref: 'a' }], { data: [{ ref: 'a' }], error: null }]), 0);
});

test('the form opens only when the latest load is ready and empty', async () => {
  assert.equal(await run([[], { data: [], error: null }]), 1);
  assert.equal(await run([[], { data: null, error: new Error('x') }]), 0);
});
