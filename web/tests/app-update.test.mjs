import assert from 'node:assert/strict';
import test from 'node:test';
import { applyUpdate, dismissUpdate, markUpdateReady, resetUpdate, safeToSwapSilently, subscribeUpdate, updateAvailable } from '../src/app-update.ts';

test('a ready update does nothing until the user applies it, and "later" hides it for this visit', () => {
  resetUpdate();
  let applied = 0, notified = 0;
  subscribeUpdate(() => { notified += 1; });
  assert.equal(updateAvailable(), false);
  markUpdateReady(() => { applied += 1; });
  assert.equal(updateAvailable(), true);
  assert.equal(applied, 0);   // 알리기만 하고 바꾸지 않는다
  dismissUpdate();
  assert.equal(updateAvailable(), false);
  assert.equal(applied, 0);
  markUpdateReady(() => { applied += 1; });   // 새 알림은 다시 보인다
  assert.equal(updateAvailable(), true);
  applyUpdate();
  assert.equal(applied, 1);
  assert.ok(notified >= 3);
});

test('the page is swapped silently only right after opening and before the user touches anything', () => {
  assert.equal(safeToSwapSilently(2_000, false), true);
  assert.equal(safeToSwapSilently(2_000, true), false);   // 이미 만졌으면 묻는다
  assert.equal(safeToSwapSilently(20_000, false), false);   // 한참 지났으면 묻는다
});

import { SWAP_WAIT_MS, setUpdatePhase, swapServiceWorker, updatePhase, applyUpdate as apply2 } from '../src/app-update.ts';

function harness({ waiting = true, activate = false } = {}) {
  const log = { reloads: 0, posted: [], timers: [], interact: new Set(), controller: new Set() };
  const worker = { state: 'installed', postMessage: (m) => { log.posted.push(m); if (activate) queueMicrotask(() => { worker.state = 'activated'; for (const l of [...worker.listeners]) l(); }); }, listeners: new Set(),
    addEventListener: (_t, l) => worker.listeners.add(l), removeEventListener: (_t, l) => worker.listeners.delete(l) };
  const registration = { waiting: waiting ? worker : null };
  const deps = {
    getRegistration: async () => registration,
    onControllerChange: (l) => { log.controller.add(l); return () => log.controller.delete(l); },
    onInteract: (l) => { log.interact.add(l); return () => log.interact.delete(l); },
    setTimer: (run, ms) => { const t = { run, ms }; log.timers.push(t); return () => { t.cleared = true; }; },
    reload: () => { log.reloads += 1; },
  };
  return { deps, log };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test('swap reloads right away when nothing is waiting', async () => {
  const { deps, log } = harness({ waiting: false });
  assert.equal(await swapServiceWorker(deps, true), 'reloaded');
  assert.equal(log.reloads, 1);
});

test('swap asks the waiting worker to skip waiting and reloads once it activates', async () => {
  const { deps, log } = harness({ activate: true });
  assert.equal(await swapServiceWorker(deps, true), 'reloaded');
  assert.deepEqual(log.posted, [{ type: 'SKIP_WAITING' }]);
  assert.equal(log.reloads, 1);
});

test('swap reloads when the controller changes', async () => {
  const { deps, log } = harness();
  const pending = swapServiceWorker(deps, true);
  await tick();
  for (const l of [...log.controller]) l();
  assert.equal(await pending, 'reloaded');
  assert.equal(log.reloads, 1);
});

test('a stuck worker never reloads back into the old version, and the registration is left alone', async () => {
  for (const byUser of [true, false]) {
    const { deps, log } = harness();
    const pending = swapServiceWorker(deps, byUser);
    await tick();
    assert.equal(log.timers[0].ms, SWAP_WAIT_MS);
    log.timers[0].run();
    assert.equal(await pending, 'deferred');
    assert.equal(log.reloads, 0);   // 등록 해제 같은 우회도 없다: 기기 알림 구독과 기다리던 알림이 남는다
  }
});

test('touching the page during the silent wait defers instead of reloading', async () => {
  const { deps, log } = harness();
  const pending = swapServiceWorker(deps, false);
  await tick();
  for (const l of [...log.interact]) l();
  assert.equal(await pending, 'deferred');
  assert.equal(log.reloads, 0);
  assert.equal(log.interact.size, 0);
});

test('while updating the apply press is ignored', () => {
  resetUpdate();
  let applied = 0;
  markUpdateReady(() => { applied += 1; });
  setUpdatePhase('busy');
  apply2();
  assert.equal(applied, 0);
  setUpdatePhase('waiting');
  markUpdateReady(() => { applied += 1; });   // 기다리는 중에 새로 알릴 일이 생기면 단추가 돌아온다
  assert.equal(updatePhase(), 'idle');
  apply2();
  assert.equal(applied, 1);
  resetUpdate();
});
