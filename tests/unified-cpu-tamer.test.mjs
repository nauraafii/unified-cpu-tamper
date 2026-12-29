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
  assert.match(src, /\/\/ @version\s+1\.2\.0/);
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
  assert.match(src, /const PLAYBACK_TS_KEY = '__j6YiAc__';/);
  assert.match(src, /if \(targetWin\[MUTEX_KEY\]\) return;/);
  assert.doesNotMatch(src, /throw new Error\('Duplicated Userscript Calling'\)/);
});

test('no raw HTML sinks (Trusted Types CSP safe)', () => {
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(codeOnly, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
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

// Drive native timer tasks, animation frames and media events independently.
async function page(hostname = 'www.youtube.com', webgl = true, embedded = false) {
  let now = 1000;
  let nextId = 0;
  const timers = new Map();
  const frames = new Map();
  const listeners = new Map();
  const schedule = repeat => (callback, delay, ...args) => {
    const id = nextId++;
    timers.set(id, { callback, delay, args, repeat });
    return id;
  };
  const native = {
    setTimeout: schedule(false),
    setInterval: schedule(true),
    clearTimeout: id => timers.delete(Number(id)),
    clearInterval: id => timers.delete(Number(id)),
    requestAnimationFrame(callback) {
      const id = nextId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: id => frames.delete(id),
  };
  const document = {
    hidden: false,
    readyState: 'complete',
    documentElement: {},
    getElementById: () => ({ contentWindow: native }),
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return { getContext: () => webgl && { getExtension: () => null } };
    },
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
  };
  const win = { ...native, document, location: { hostname, pathname: '/watch' } };
  win.window = win;
  win.top = embedded ? {} : win;
  const errors = [];
  const ctx = vm.createContext({
    ...win, Window: class {}, Date: { now: () => now }, performance: { now: () => now },
    queueMicrotask(fn) { try { fn(); } catch (err) { errors.push(err); } },
  });
  vm.runInContext(src, ctx);
  await Promise.resolve();
  await Promise.resolve();
  function fire(id, ms = 4) {
    const { callback, repeat, args } = timers.get(id);
    if (!repeat) timers.delete(id);
    now += ms;
    callback.apply(win, args);
  }
  return {
    win, native, frames, timers, document, errors, fire,
    advance(ms) { now += ms; },
    event(type, target = {}) {
      for (const fn of listeners.get(type) || []) fn({ type, target, buttons: target.buttons });
    },
    frame() {
      for (const [id, fn] of [...frames]) if (frames.delete(id)) fn(now);
    },
    burst(id) { for (let i = 0; i < 12; i++) fire(id); },
    reinject() { vm.runInContext(src, ctx); },
  };
}

test('generic websites and WebGL fallback keep native timeout nesting and animation frames', async () => {
  for (const host of ['example.com', 'www.youtube.com']) {
    const p = await page(host, false);
    for (const key of ['setTimeout', 'requestAnimationFrame', 'cancelAnimationFrame']) {
      assert.equal(p.win[key], p.native[key]);
    }
    const wrapper = p.win.setInterval;
    p.reinject();
    assert.equal(p.win.setInterval, wrapper);
    assert.equal(p.timers.size + p.frames.size, 0);
  }
});

test('one-offs, first ticks and slow timers run immediately in the native task during playback', async () => {
  const p = await page();
  p.event('timeupdate');
  const seen = [];
  function cb(arg) { assert.equal(this, p.win); seen.push(arg); }
  p.fire(p.win.setTimeout(cb, 0, 'timeout'));
  p.fire(p.win.setInterval(cb, 1, 'first'));
  p.burst(p.win.setInterval(cb, 100, 'slow'));
  assert.deepEqual(seen, ['timeout', 'first', ...Array(12).fill('slow')]);
  assert.equal(p.frames.size, 0);
  assert.equal(p.timers.size, 2);
});

test('native handler and delay conversion is preserved in both modes', async () => {
  for (const host of ['example.com', 'music.youtube.com']) {
    const p = await page(host);
    for (const key of ['setTimeout', 'setInterval']) {
      const delay = { valueOf() { throw Error('unexpected coercion'); } };
      const id = p.win[key]('run()', delay, 42);
      assert.equal(p.timers.get(id).callback, 'run()');
      assert.equal(p.timers.get(id).delay, delay);
      assert.deepEqual(p.timers.get(id).args, [42]);
      p.win.clearTimeout(id);
      assert.equal(p.timers.size, 0);
    }
  }
});

test('fast intervals share a single frame and watchdog, collapse ticks and allow cross-clear', async () => {
  for (const host of ['example.com', 'www.youtube.com']) {
    const p = await page(host);
    p.event('playing');
    let calls = 0;
    const a = p.win.setInterval(function (n) { assert.equal(this, p.win); calls += n; }, 1, 1);
    const b = p.win.setInterval(() => calls += 100, 1);
    p.burst(a);
    p.burst(b);
    assert.equal(p.frames.size, 1);
    assert.equal(p.timers.size, 3);
    const before = calls;
    p.fire(a);
    p.fire(b);
    assert.equal(calls, before);
    p.win.clearTimeout(String(b));
    p.frame();
    assert.equal(calls, before + 1);
    assert.equal(p.timers.size, 1);
    p.burst(a);
    p.win.clearInterval(a);
    assert.equal(p.frames.size + p.timers.size, 0);
  }
});

test('watchdog drains pending callbacks once and cancels the outstanding frame', async () => {
  const p = await page();
  p.event('timeupdate');
  let calls = 0;
  const id = p.win.setInterval(() => calls++, 0);
  p.burst(id);
  const before = calls;
  const watchdog = [...p.timers.keys()].find(key => key !== id);
  assert.equal(p.timers.get(watchdog).delay, 150);
  p.fire(watchdog, 150);
  p.frame();
  assert.equal(calls, before + 1);
  assert.equal(p.frames.size, 0);
  p.burst(id);
  assert.equal(calls, before + 13);
  assert.equal(p.frames.size, 0);
  p.advance(5100);
  p.event('timeupdate');
  p.burst(id);
  assert.equal(p.frames.size, 1);
});

test('ordinary subframes retain native timers even when visibility is misleading', async () => {
  const p = await page('example.com', true, true);
  for (const name of Object.keys(p.native)) assert.equal(p.win[name], p.native[name]);
});

test('a queued callback can cancel another and exceptions cannot strand the batch', async () => {
  const p = await page('example.com');
  let flushing = false;
  const calls = [];
  const a = p.win.setInterval(() => {
    if (flushing) { p.win.clearInterval(b); throw Error('expected'); }
  }, 1);
  const b = p.win.setInterval(() => calls.push('b'), 1);
  const c = p.win.setInterval(() => calls.push('c'), 1);
  for (const id of [a, b, c]) p.burst(id);
  calls.length = 0;
  flushing = true;
  p.frame();
  assert.deepEqual(calls, ['c']);
  assert.equal(p.errors[0].message, 'expected');
});

test('hidden, paused, ended, stale, picture-in-picture and input states bypass frame waits', async () => {
  for (const state of ['hidden', 'pause', 'ended', 'stale', 'pip', 'keydown', 'pointerdown', 'wheel', 'scroll']) {
    const p = await page();
    const media = { paused: false };
    p.event('timeupdate', media);
    let calls = 0;
    const id = p.win.setInterval(() => calls++, 1);
    p.burst(id);
    assert.equal(p.frames.size, 1);
    if (state === 'hidden') { p.document.hidden = true; p.event('visibilitychange'); }
    else if (state === 'stale') p.advance(801);
    else if (state === 'pip') p.document.pictureInPictureElement = media;
    else p.event(state, media);
    const before = calls;
    p.burst(id);
    assert.equal(calls, before + 12, state);
    assert.equal(p.frames.size, 0, state);
    assert.equal(p.timers.size, 1, state);
  }
});

test('playback gating resumes after visibility and input transitions, paused seeking stays native', async () => {
  const p = await page();
  const id = p.win.setInterval(() => {}, 0);
  p.event('timeupdate', { paused: true });
  p.burst(id);
  assert.equal(p.frames.size, 0);
  p.event('playing');
  p.burst(id);
  assert.equal(p.frames.size, 1);
  p.document.hidden = true;
  p.event('visibilitychange');
  assert.equal(p.frames.size, 0);
  p.document.hidden = false;
  p.event('visibilitychange');
  p.event('pointerdown');
  p.burst(id);
  assert.equal(p.frames.size, 0);
  p.advance(300);
  p.burst(id);
  assert.equal(p.frames.size, 1);
});

test('only sustained direct timeout recursion gets a delay floor during visible playback', async () => {
  const p = await page();
  p.event('playing');
  let id;
  function tick(arg) { assert.equal(arg, 42); id = p.win.setTimeout(tick, 0, arg); }
  id = p.win.setTimeout(tick, 0, 42);
  for (let i = 0; i < 10; i++) p.fire(id, p.timers.get(id).delay);
  assert.equal(p.timers.get(id).delay, 16);
  const independent = p.win.setTimeout(tick, 0, 42);
  assert.equal(p.timers.get(independent).delay, 0);
  p.event('pause');
  p.fire(id);
  assert.equal(p.timers.get(id).delay, 0);
  p.win.clearInterval(id);
  assert.equal(p.timers.has(id), false);
});

test('slow actual ticks and sustained dragging stay immediate even for a requested 1 ms timer', async () => {
  const p = await page('example.com');
  let count = 0;
  const id = p.win.setInterval(() => count++, 1);
  for (let i = 0; i < 20; i++) p.fire(id, 25);
  assert.equal(count, 20);
  p.event('pointerdown');
  for (let i = 0; i < 8; i++) {
    p.advance(100);
    p.event('pointermove', { buttons: 1 });
    p.burst(id);
  }
  assert.equal(count, 116);
  assert.equal(p.frames.size, 0);
  p.advance(250);
  p.event('pointermove', { buttons: 0 });
  p.burst(id);
  assert.equal(p.frames.size, 1);
});

test('rapid recursion does not leak across callbacks or exceptions', async () => {
  const p = await page();
  p.event('playing');
  let id;
  let n = 0;
  function tick() {
    if (++n === 7) throw Error('expected');
    id = p.win.setTimeout(tick);
  }
  id = p.win.setTimeout(tick);
  for (let i = 0; i < 6; i++) p.fire(id);
  assert.equal(p.timers.get(id).delay, 16);
  assert.throws(() => p.fire(id), /expected/);
  id = p.win.setTimeout(tick, 0);
  assert.equal(p.timers.get(id).delay, 0);
});
