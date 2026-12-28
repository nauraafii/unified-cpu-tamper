import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../unified-cpu-tamer.user.js', import.meta.url));
const src = fs.readFileSync(FILE, 'utf8');

test('valid JS syntax via node --check', () => {
  execFileSync(process.execPath, ['--check', FILE], { stdio: 'pipe' });
});

test('header metadata matches repository and MAIN_WORLD directives', () => {
  assert.match(src, /\/\/ @name\s+Unified CPU Tamer\r?$/m);
  assert.match(src, /\/\/ @namespace\s+https:\/\/github\.com\/nauraafii\/unified-cpu-tamper/);
  assert.match(src, /\/\/ @version\s+1\.1\.0/);
  assert.match(src, /\/\/ @license\s+MIT/);
  assert.match(src, /\/\/ @downloadURL\s+https:\/\/raw\.githubusercontent\.com\/nauraafii\/unified-cpu-tamper\/main\/unified-cpu-tamer\.user\.js/);
  assert.match(src, /\/\/ @updateURL\s+https:\/\/raw\.githubusercontent\.com\/nauraafii\/unified-cpu-tamper\/main\/unified-cpu-tamer\.user\.js/);
  assert.match(src, /\/\/ @grant\s+none/);
  assert.match(src, /\/\/ @unwrap/);
  assert.match(src, /\/\/ @inject-into\s+page/);
  assert.match(src, /\/\/ @sandbox\s+raw/);
  assert.match(src, /\/\/ @run-at\s+document-start/);
  assert.match(src, /\/\/ @allFrames\s+true/);
});

test('preserves external compatibility keys and exits silently on duplicate execution', () => {
  assert.match(src, /const MUTEX_KEY = 'nzsxclvflluv';/);
  assert.match(src, /const CLEAN_IFRAME_ID = 'vanillajs-iframe-v1';/);
  assert.match(src, /const FRAME_SIGNAL_ID = 'a-f';/);
  assert.match(src, /const PLAYBACK_TS_KEY = '__j6YiAc__';/);
  assert.match(src, /if \(targetWin\[MUTEX_KEY\]\) return;/);
  assert.doesNotMatch(src, /throw new Error\('Duplicated Userscript Calling'\)/);
});

test('forwards non-function timer arguments via reflectApply in both modes', () => {
  const matches = src.match(/if \(typeof \w+ !== 'function'\)\s*\{?\s*return reflectApply\(/g) || [];
  assert.ok(matches.length >= 4, `Expected >= 4 reflectApply non-function guards, got ${matches.length}`);
});

test('no raw HTML sinks (Trusted Types CSP safe)', () => {
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(codeOnly, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
});

test('clearTimeout/clearInterval never short-circuits native clear', () => {
  assert.doesNotMatch(src, /delete\(cid\)\s*\|\|\s*/);
  assert.match(src, /activeTimers\.delete\(timerId\);\s*clearNative\(timerId\);/);
});

test('runtime Mode B preserves strict-mode `this === window` with and without args', async () => {
  const docEl = { appendChild() {}, insertBefore() {}, firstChild: null };
  const fakeFrameWin = {
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 5),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  const mockDoc = {
    readyState: 'complete',
    documentElement: docEl,
    head: { appendChild() {} },
    addEventListener() {},
    getElementById() { return null; },
    createElement(tag) {
      if (tag === 'canvas') return { getContext() { return { getExtension() { return { loseContext() {} }; } }; } };
      if (tag === 'iframe') return { id: '', sandbox: '', contentWindow: fakeFrameWin };
      return { appendChild() {}, remove() {} };
    },
    createElementNS() { return { isConnected: false }; },
  };

  const win = {
    location: { hostname: 'www.youtube.com', pathname: '/watch' },
    document: mockDoc,
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    requestAnimationFrame: fakeFrameWin.requestAnimationFrame,
    cancelAnimationFrame: fakeFrameWin.cancelAnimationFrame,
  };
  win.window = win;
  win.top = win;
  win.self = win;
  win.Window = function Window() {};
  Object.setPrototypeOf(win, win.Window.prototype);

  const ctx = vm.createContext({ ...win, queueMicrotask, performance, console, URL, Blob });
  ctx.window = win;
  vm.runInContext(src, ctx);
  await new Promise((r) => setTimeout(r, 30));

  const thisNoArgs = await new Promise((resolve) => {
    win.setTimeout(function () {
      'use strict';
      resolve(this === win);
    }, 5);
  });
  const thisWithArgs = await new Promise((resolve) => {
    win.setTimeout(function (val) {
      'use strict';
      resolve(`${this === win}:${val}`);
    }, 5, 42);
  });

  assert.equal(thisNoArgs, true);
  assert.equal(thisWithArgs, 'true:42');
});

test('runtime Mode B cancels stale rawRAF handle when watchdog fires', async () => {
  let nextRafId = 1;
  const pendingRafs = new Map();
  let cancelledCount = 0;

  const fakeFrameWin = {
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (pendingRafs.delete(id)) cancelledCount += 1;
    },
  };

  let timeupdateHandler = null;
  const mockDoc = {
    readyState: 'complete',
    documentElement: { appendChild() {}, insertBefore() {}, firstChild: null },
    head: { appendChild() {} },
    addEventListener(ev, fn) { if (ev === 'timeupdate') timeupdateHandler = fn; },
    getElementById() { return null; },
    createElement(tag) {
      if (tag === 'canvas') return { getContext() { return { getExtension() { return { loseContext() {} }; } }; } };
      if (tag === 'iframe') return { id: '', sandbox: '', contentWindow: fakeFrameWin };
      return { appendChild() {}, remove() {} };
    },
    createElementNS() { return {}; },
  };

  const win = {
    location: { hostname: 'www.youtube.com', pathname: '/watch' },
    document: mockDoc,
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    requestAnimationFrame: fakeFrameWin.requestAnimationFrame,
    cancelAnimationFrame: fakeFrameWin.cancelAnimationFrame,
  };
  win.window = win;
  win.top = win;
  win.self = win;
  win.Window = function Window() {};
  Object.setPrototypeOf(win, win.Window.prototype);

  const ctx = vm.createContext({ ...win, queueMicrotask, performance, console, URL, Blob });
  ctx.window = win;
  vm.runInContext(src, ctx);
  await new Promise((r) => setTimeout(r, 25));

  timeupdateHandler();
  const donePromise = new Promise((resolve) => {
    win.setTimeout(() => resolve('done'), 5);
  });

  await new Promise((r) => setTimeout(r, 190));
  assert.ok(cancelledCount >= 1);
  assert.ok(pendingRafs.size <= 1);

  for (const [, cb] of [...pendingRafs.entries()]) cb(performance.now());
  assert.equal(await donePromise, 'done');
});

test('runtime Mode A accepts DocumentTimeline at currentTime === 0 and keeps MonotonicTimeline relative', async () => {
  let docTimelineCalls = 0;
  class FakeDocTimeline {
    get currentTime() {
      docTimelineCalls += 1;
      return 0;
    }
  }

  let moCallback = null;
  class FakeMO {
    constructor(cb) { moCallback = cb; }
    observe() {}
  }

  const mockDoc = {
    documentElement: null,
    createComment(data) {
      return {
        _data: data,
        get data() { return this._data; },
        set data(v) { this._data = v; queueMicrotask(() => moCallback && moCallback()); },
      };
    },
  };

  let rafCb = null;
  const win = {
    location: { hostname: 'example.com', pathname: '/' },
    document: mockDoc,
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    requestAnimationFrame(cb) { rafCb = cb; return 1; },
    cancelAnimationFrame() {},
  };
  win.window = win;
  win.top = win;
  win.self = win;
  win.Window = function Window() {};
  Object.setPrototypeOf(win, win.Window.prototype);

  const channels = [];
  class TrackedMessageChannel extends MessageChannel {
    constructor() {
      super();
      channels.push(this);
    }
  }

  const ctx = vm.createContext({
    ...win,
    DocumentTimeline: FakeDocTimeline,
    MutationObserver: FakeMO,
    MessageChannel: TrackedMessageChannel,
    queueMicrotask,
    performance,
    console,
  });
  ctx.window = win;
  vm.runInContext(src, ctx);

  const beforeCalls = docTimelineCalls;
  const tsPromise = new Promise((resolve) => win.requestAnimationFrame(resolve));
  rafCb(100);
  const ts = await tsPromise;
  for (const ch of channels) {
    ch.port1.close();
    ch.port2.close();
  }
  assert.ok(docTimelineCalls > beforeCalls);
  assert.equal(ts, 100);
  assert.doesNotMatch(src, /this\.startTime\s*=\s*performance\.timeOrigin/);
});

test('runtime Mode B removes <noscript><iframe> container on SecurityError', async () => {
  let appended = 0;
  let removed = 0;

  const mockDoc = {
    readyState: 'complete',
    documentElement: {
      appendChild() { appended += 1; },
      insertBefore() {},
      firstChild: null,
    },
    head: { appendChild() {} },
    addEventListener() {},
    getElementById() { return null; },
    createElement(tag) {
      if (tag === 'canvas') return { getContext() { return { getExtension() { return { loseContext() {} }; } }; } };
      if (tag === 'iframe') {
        return {
          id: '',
          sandbox: '',
          contentWindow: {
            get requestAnimationFrame() {
              throw new Error('SecurityError');
            },
          },
        };
      }
      return { appendChild() {}, remove() { removed += 1; } };
    },
    createElementNS() { return {}; },
  };

  const win = {
    location: { hostname: 'www.youtube.com', pathname: '/watch' },
    document: mockDoc,
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 5),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  win.window = win;
  win.top = win;
  win.self = win;
  win.Window = function Window() {};
  Object.setPrototypeOf(win, win.Window.prototype);

  const ctx = vm.createContext({ ...win, queueMicrotask, performance, console, URL, Blob });
  ctx.window = win;
  vm.runInContext(src, ctx);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(appended, 1);
  assert.equal(removed, 1);
});
