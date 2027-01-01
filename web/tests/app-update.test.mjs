import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import * as update from '../src/app-update.ts';
import { applyUpdate, dismissUpdate, markUpdateReady, resetUpdate, safeToSwapSilently, setUpdatePhase, subscribeUpdate, swapServiceWorker, SWAP_WAIT_MS, updateAvailable } from '../src/app-update.ts';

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

test('a silent swap requires a hidden document and no editing', () => {
  assert.equal(safeToSwapSilently('visible', false), false);
  assert.equal(safeToSwapSilently('visible', true), false);
  assert.equal(safeToSwapSilently('hidden', false), true);
  assert.equal(safeToSwapSilently('hidden', true), false);
  // 로그인 화면은 보이는 채로도 바꾼다.
  assert.equal(safeToSwapSilently('visible', false, true), true);
  assert.equal(safeToSwapSilently('visible', true, true), false);
});

function harness({ waiting = true, activate = false } = {}) {
  const log = { reloads: 0, posted: [], timers: [], controller: new Set(), allowed: true };
  const worker = { state: 'installed', postMessage: (m) => { log.posted.push(m); if (activate) queueMicrotask(() => { worker.state = 'activated'; for (const l of [...worker.listeners]) l(); }); }, listeners: new Set(),
    addEventListener: (_t, l) => worker.listeners.add(l), removeEventListener: (_t, l) => worker.listeners.delete(l) };
  const registration = { waiting: waiting ? worker : null };
  const deps = {
    getRegistration: async () => registration,
    onControllerChange: (l) => { log.controller.add(l); return () => log.controller.delete(l); },
    canReload: () => log.allowed,
    setTimer: (run, ms) => { const t = { run, ms }; log.timers.push(t); return () => { t.cleared = true; }; },
    reload: () => { log.reloads += 1; return true; },
  };
  return { deps, log };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test('swap reloads right away when nothing is waiting', async () => {
  const { deps, log } = harness({ waiting: false });
  assert.equal(await swapServiceWorker(deps), 'reloaded');
  assert.equal(log.reloads, 1);
});

test('swap asks the waiting worker to skip waiting and reloads once it activates', async () => {
  const { deps, log } = harness({ activate: true });
  assert.equal(await swapServiceWorker(deps), 'reloaded');
  assert.deepEqual(log.posted, [{ type: 'SKIP_WAITING' }]);
  assert.equal(log.reloads, 1);
});

test('swap reloads when the controller changes', async () => {
  const { deps, log } = harness();
  const pending = swapServiceWorker(deps);
  await tick();
  for (const l of [...log.controller]) l();
  assert.equal(await pending, 'reloaded');
  assert.equal(log.reloads, 1);
});

test('a stuck worker never reloads back into the old version, and the registration is left alone', async () => {
  const { deps, log } = harness();
  const pending = swapServiceWorker(deps);
  await tick();
  assert.equal(log.timers[0].ms, SWAP_WAIT_MS);
  log.timers[0].run();
  assert.equal(await pending, 'deferred');
  assert.equal(log.reloads, 0);
});

test('returning during registration lookup prevents a silent reload even without a waiting worker', async () => {
  const { deps, log } = harness({ waiting: false });
  const pending = swapServiceWorker(deps);
  log.allowed = false;
  assert.equal(await pending, 'deferred');
  assert.equal(log.reloads, 0);
  assert.deepEqual(log.posted, []);
});

test('returning while the worker is activating defers a silent reload', async () => {
  const { deps, log } = harness();
  const pending = swapServiceWorker(deps);
  await tick();
  assert.equal(log.posted.length, 1);
  log.allowed = false;
  for (const l of [...log.controller]) l();
  assert.equal(await pending, 'deferred');
  assert.equal(log.reloads, 0);
  assert.equal(log.controller.size, 0);
});

test('a visible or edited document neither activates a waiting worker nor reloads', async () => {
  for (const [visibility, editing] of [['visible', false], ['hidden', true]]) {
    const { deps, log } = harness({ activate: true });
    deps.canReload = () => safeToSwapSilently(visibility, editing);
    assert.equal(await swapServiceWorker(deps), 'deferred');
    assert.deepEqual(log.posted, []);
    assert.equal(log.reloads, 0);
  }
});

test('a hidden reader can activate the worker and reload', async () => {
  const { deps, log } = harness({ activate: true });
  deps.canReload = () => safeToSwapSilently('hidden', false);
  assert.equal(await swapServiceWorker(deps), 'reloaded');
  assert.equal(log.reloads, 1);
});

test('an unavailable worker defers and removes listeners and timers', async () => {
  const { deps, log } = harness();
  deps.getRegistration = async () => ({ waiting: {
    state: 'installed', postMessage() { throw new Error('worker gone'); },
    addEventListener() {}, removeEventListener() {},
  } });
  assert.equal(await swapServiceWorker(deps), 'deferred');
  assert.equal(log.reloads, 0);
  assert.equal(log.controller.size, 0);
  assert.ok(log.timers.every((timer) => timer.cleared));
});

test('failed screen persistence defers the reload', async () => {
  const { deps } = harness({ activate: true });
  deps.reload = () => false;
  assert.equal(await swapServiceWorker(deps), 'deferred');
});

test('while updating the apply press is ignored', () => {
  resetUpdate();
  let applied = 0;
  markUpdateReady(() => { applied += 1; });
  setUpdatePhase('busy');
  applyUpdate();
  assert.equal(applied, 0);
  setUpdatePhase('idle');
  applyUpdate();
  assert.equal(applied, 1);
  resetUpdate();
});

// Run the actual entry-point logic with browser boundaries replaced, so regressions
// cover event wiring as well as the worker helper.

function entryHarness() {
  resetUpdate();
  const events = new Map();
  const documentEvents = new Map();
  const fields = [];
  const timers = [];
  const storage = new Map();
  let modal = false, mutations = () => {};
  class Field {
    constructor(type = 'textarea', value = '') { this.tagName = type === 'textarea' ? 'TEXTAREA' : 'INPUT'; this.type = type; this.value = value; this.search = false; }
    closest(selector) {
      if (selector.includes(':not(')) throw new SyntaxError('old selector engine');
      if (selector === '.search') return this.search ? {} : null;
      return this;
    }
    getAttribute() { return null; }
  }
  const app = { prepareReload: () => true };
  const document = {
    visibilityState: 'visible', activeElement: null,
    querySelector: (selector) => selector === 'notice-app' ? app : modal ? {} : null,
    querySelectorAll: () => fields,
    addEventListener: (type, fn) => documentEvents.set(type, fn),
  };
  const state = { reloads: 0, worker: {}, registration: undefined };
  const context = vm.createContext({
    ...update, document, Element: Field,
    MutationObserver: class { constructor(fn) { mutations = fn; } observe() {} },
    navigator: { serviceWorker: { getRegistration: async () => state.registration, addEventListener() {}, removeEventListener() {} } },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    registerSW: (options) => { state.worker = options; },
    Date, Promise,
    window: {
      addEventListener: (type, fn) => events.set(type, fn),
      setTimeout: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; }, clearTimeout() {}, setInterval() {},
      location: { reload: () => { state.reloads++; } },
    },
  });
  const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const start = source.indexOf('// 폼마다');
  vm.runInContext(stripTypeScriptTypes(source.slice(start)), context);
  return {
    state, document, fields, Field, app, timers, storage,
    event: (type, target) => events.get(type)?.({ target, preventDefault() {} }),
    visibility: (value) => { document.visibilityState = value; documentEvents.get('visibilitychange')?.(); },
    modal: (value) => { modal = value; mutations(); },
  };
}

function waitingWorker(h) {
  const listeners = new Set();
  const worker = { state: 'installed', postMessage() {}, addEventListener: (_t, fn) => listeners.add(fn), removeEventListener: (_t, fn) => listeners.delete(fn) };
  h.state.registration = { waiting: worker };
  return () => { worker.state = 'activated'; h.state.registration = undefined; for (const fn of [...listeners]) fn(); };
}

test('1/6: clearing or submitting a blurred draft allows silent replacement on old selector engines', async () => {
  for (const submit of [false, true]) {
    const h = entryHarness();
    const field = new h.Field('textarea', 'draft');
    h.fields.push(field);
    assert.doesNotThrow(() => h.event('input', field));
    h.state.worker.onNeedRefresh();
    h.visibility('hidden');
    await tick();
    assert.equal(h.state.reloads, 0);
    if (submit) h.fields.length = 0;
    else { field.value = ''; h.event('input', field); }
    h.visibility('visible'); h.visibility('hidden');
    await tick();
    assert.equal(h.state.reloads, 1);
  }
});

test('1: existing values, focus and dialogs block silent reload; search and switches do not', async () => {
  for (const reason of ['value', 'focus', 'dialog', 'search', 'checkbox']) {
    const h = entryHarness();
    const field = new h.Field(reason === 'search' ? 'search' : reason === 'checkbox' ? 'checkbox' : 'textarea', reason === 'focus' ? '' : 'value');
    field.search = reason === 'search'; h.fields.push(field);
    if (reason === 'focus' || reason === 'search') h.document.activeElement = field;
    if (reason === 'dialog') h.modal(true);
    h.state.worker.onNeedRefresh(); h.visibility('hidden'); await tick();
    assert.equal(h.state.reloads, ['search', 'checkbox'].includes(reason) ? 1 : 0, reason);
  }
});

test('2: a button approval survives scrolling, touch, clicks and late activation', async () => {
  const h = entryHarness(); const activate = waitingWorker(h);
  h.state.worker.onNeedRefresh(); applyUpdate(); await tick();
  for (const type of ['wheel', 'touchstart', 'pointerdown', 'click']) h.event(type);
  h.timers.find((timer) => timer.ms === SWAP_WAIT_MS).fn(); await tick();
  assert.equal(h.state.reloads, 0);
  activate(); h.state.worker.onNeedReload(); await tick();
  assert.equal(h.state.reloads, 1);
});

test('2: new input, focus or a dialog revokes approval even if later cleared', async () => {
  for (const type of ['input', 'change', 'focusin', 'dialog']) {
    const h = entryHarness(); const activate = waitingWorker(h);
    h.state.worker.onNeedRefresh(); applyUpdate(); await tick();
    if (type === 'dialog') { h.modal(true); h.modal(false); }
    else h.event(type, new h.Field());
    h.timers.find((timer) => timer.ms === SWAP_WAIT_MS).fn(); await tick();
    activate(); h.state.worker.onNeedReload(); await tick();
    assert.equal(h.state.reloads, 0, type);
  }
});

test('3: missing chunks bypass the cooldown when hidden, but visible readers get a prompt', async () => {
  for (const visibility of ['visible', 'hidden']) {
    const h = entryHarness(); h.storage.set('silent-swap-at', String(Date.now()));
    h.visibility(visibility); h.event('vite:preloadError'); await tick();
    assert.equal(h.state.reloads, visibility === 'hidden' ? 1 : 0);
    if (visibility === 'visible') { assert.equal(updateAvailable(), true); h.visibility('hidden'); await tick(); assert.equal(h.state.reloads, 1); }
  }
});

test('4: returning during lookup, activation timeout or persistence failure consumes no silent swap slot', async () => {
  for (const failure of ['return', 'timeout', 'storage']) {
    const h = entryHarness();
    if (failure === 'return') h.state.registration = undefined;
    if (failure === 'timeout') waitingWorker(h);
    if (failure === 'storage') h.app.prepareReload = () => false;
    h.state.worker.onNeedRefresh(); h.visibility('hidden');
    if (failure === 'return') h.visibility('visible');
    await tick();
    if (failure === 'timeout') { h.timers.find((timer) => timer.ms === SWAP_WAIT_MS).fn(); await tick(); }
    assert.equal(h.storage.has('silent-swap-at'), false, failure);
    h.app.prepareReload = () => true; h.state.registration = undefined;
    h.visibility('visible'); h.visibility('hidden'); await tick();
    assert.equal(h.state.reloads, 1, failure);
    assert.ok(h.storage.has('silent-swap-at'));
  }
});

function scrollHarness({ reading = true, savedReading = reading, pending = true, tall = false, desktopDetailPending = false } = {}) {
  let frame, now = 0, visible = true;
  const timers = [];
  const pane = { scrollHeight: tall ? 2000 : 100, clientHeight: 100, scrollTo: () => { h.restored++; } };
  const app = { reloadNoticePending: pending, classList: { add: () => { visible = false; }, remove: () => { visible = true; } } };
  const context = vm.createContext({
    document: { querySelector: (selector) => {
      if (selector === 'notice-app') return app;
      if (selector === '.reading') return reading ? {} : null;
      if (selector === '.reading, .detail-pane notice-detail-screen') return reading || desktopDetailPending ? {} : null;
      if (desktopDetailPending && selector.includes('.detail-title')) return {}; // title is already in the loading skeleton
      if (selector === '.list-pane' || selector === 'notice-rows-screen' || selector.includes('notice-rows-screen,')) return pane;
      return null;
    }, scrollingElement: pane },
    history: { scrollRestoration: 'auto' }, scrollY: 0,
    requestAnimationFrame: (fn) => { frame = fn; return 1; }, cancelAnimationFrame: () => { frame = null; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 1; }, clearTimeout() {}, addEventListener() {}, removeEventListener() {},
  });
  const source = readFileSync(new URL('../src/scroll-memory.ts', import.meta.url), 'utf8').replaceAll('export ', '');
  vm.runInContext(stripTypeScriptTypes(source), context);
  const h = { app, pane, timers, restored: 0, visible: () => visible, step: (at) => { now = at; const fn = frame; frame = null; fn?.(now); },
    restore: () => vm.runInContext(`restoreUpdateScroll({ positions: { '${desktopDetailPending ? '.detail-pane' : '.list-pane'}': 500 }, surface: '${savedReading ? 'reading' : 'list'}' })`, context), running: () => !!frame };
  return h;
}

test('5: reveal by one second while slow detail restoration continues to four seconds', () => {
  const h = scrollHarness(); h.restore(); h.step(0);
  assert.equal(h.visible(), false);
  for (const timer of h.timers) if (timer.ms <= 1100) timer.fn();
  h.step(1001);
  assert.equal(h.visible(), true);
  assert.equal(h.running(), true);
  h.step(4001); assert.equal(h.running(), false);
});

test('5: a rendered list is revealed immediately when the saved notice disappeared', () => {
  const h = scrollHarness({ reading: false, savedReading: true, pending: false }); h.restore(); h.step(0);
  assert.equal(h.visible(), true);
  assert.equal(h.running(), true); // still retry scroll if the list grows
  h.step(4001); assert.equal(h.running(), false);
  assert.equal(h.restored, 0); // never scroll the replacement list to the missing detail's offset
});

test('7: reload screen is consumed only within five minutes, with invalid or future timestamps rejected', () => {
  const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
  const fn = source.slice(source.indexOf('function takeReloadScreen()'), source.indexOf('\nexport const TABS'));
  const now = Date.now();
  for (const [savedAt, expected] of [[now - 299999, true], [now - 300001, false], [undefined, false], ['bad', false], [now + 10000, false]]) {
    let consumed = false;
    const saved = { savedAt, href: 'https://example.test/', screen: {}, scroll: {} };
    const context = vm.createContext({ Date: class extends Date { static now() { return now; } }, location: { href: saved.href }, RELOAD_SCREEN: 'update-screen', sessionStorage: {
      getItem: () => JSON.stringify(saved), removeItem: () => { consumed = true; },
    } });
    const result = vm.runInContext(stripTypeScriptTypes(fn + '\ntakeReloadScreen()'), context);
    assert.equal(!!result, expected, String(savedAt)); assert.equal(consumed, true);
  }
  assert.match(source.slice(source.indexOf('prepareReload(): boolean'), source.indexOf('private restoreReloadScreen')), /savedAt:\s*Date\.now\(\)/);
});


test('5: desktop list rendering does not reveal a detail pane whose body is still pending', () => {
  const h = scrollHarness({ reading: false, pending: false, desktopDetailPending: true });
  h.restore(); h.step(0);
  assert.equal(h.visible(), false);
  for (const timer of h.timers) if (timer.ms <= 1100) timer.fn();
  assert.equal(h.visible(), true);
  assert.equal(h.running(), true);
});
