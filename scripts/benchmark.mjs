// Optional Chromium comparison. All HTTPS documents and media are served from memory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const file = 'unified-cpu-tamer.user.js';
const versions = {
  native: '',
  '1.1.0': execFileSync('git', ['show', '3a80cb5:' + file], { encoding: 'utf8' }),
  current: readFileSync(file, 'utf8'),
};
// Write a seekable WebM with duration and cue metadata before loading it into memory.
const dir = mkdtempSync(join(tmpdir(), 'cpu-tamer-'));
let video;
try {
  const path = join(dir, 'test.webm');
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-t', '5', '-c:v', 'libvpx', '-deadline', 'realtime', '-threads', '2',
    '-b:v', '600k', path,
  ]);
  video = readFileSync(path);
} finally {
  rmSync(dir, { recursive: true });
}
const browser = await chromium.launch({ executablePath: process.argv[2], chromiumSandbox: true });

async function measure(version, youtube) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', route => {
    if (route.request().url().endsWith('/video.webm')) {
      return route.fulfill({ contentType: 'video/webm', body: video });
    }
    return route.fulfill({ contentType: 'text/html', body: '<!DOCTYPE html><body></body>' });
  });
  await page.addInitScript({ content: `
    if (location.protocol === 'https:') {
      window.before = { setTimeout, setInterval, requestAnimationFrame, cancelAnimationFrame };
      ${versions[version]}
    }
  ` });
  await page.goto(youtube ? 'https://www.youtube.com/watch' : 'https://example.org/');
  await page.waitForTimeout(600);
  if (youtube && version !== 'native') {
    assert.ok(await page.evaluate(() => window.__j6YiAc__), 'YouTube mode needs WebGL');
  }
  if (version === 'current') {
    await page.evaluate(async () => {
      const check = (ok, name) => { if (!ok) throw Error(name); };
      check(before.requestAnimationFrame === requestAnimationFrame, 'wrapped rAF');
      check(before.cancelAnimationFrame === cancelAnimationFrame, 'wrapped cancellation');
      check(before.setInterval !== setInterval, 'scheduler missing');
      check(!document.getElementById('vanillajs-iframe-v1'), 'iframe cleanup');
      check(!document.getAnimations().length, 'unexpected animation');
      const frame = document.createElement('iframe');
      frame.src = 'https://child.example.org/frame';
      frame.hidden = true;
      await new Promise(resolve => { frame.onload = resolve; document.body.append(frame); });
    });
    const child = page.frame({ url: 'https://child.example.org/frame' });
    assert.ok(await child.evaluate(() => setInterval === before.setInterval));
    await page.evaluate(() => document.querySelector('iframe').remove());
  }
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  async function metrics() {
    const result = await session.send('Performance.getMetrics');
    return Object.fromEntries(result.metrics.map(m => [m.name, m.value]));
  }
  await page.waitForTimeout(200);
  const start = await metrics();
  await page.waitForTimeout(2000);
  const end = await metrics();
  const results = await page.evaluate(async youtube => {
    const sleep = ms => new Promise(resolve => before.setTimeout.call(window, resolve, ms));
    const median = a => a.sort((a, b) => a - b)[Math.floor(a.length / 2)];
    const chain = [];
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      await new Promise(resolve => {
        let count = 0;
        function tick() {
          if (++count === 100) resolve();
          else setTimeout(tick, 0);
        }
        setTimeout(tick, 0);
      });
      chain.push(Math.round(performance.now() - t));
    }
    let media;
    if (youtube) {
      media = document.createElement('video');
      media.muted = true;
      media.src = URL.createObjectURL(await (await fetch('/video.webm')).blob());
      document.body.append(media);
      await media.play();
      await sleep(300);
    }
    const samples = [];
    for (let i = 0; i < 21; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const t = performance.now();
      await new Promise(resolve => setTimeout(resolve, 0));
      samples.push(performance.now() - t);
    }
    let calls = 0;
    let wrongArgs = false;
    const id = setInterval(function (value) {
      'use strict';
      if (this !== window || value !== 42) wrongArgs = true;
      calls++;
    }, 1, 42);
    await sleep(1000);
    clearTimeout(id);
    const count = calls;
    await sleep(100);
    if (wrongArgs || !count || count !== calls) throw Error('interval delivery or cancellation');
    const quality = media?.getVideoPlaybackQuality();
    if (media && (media.paused || media.currentTime < 1 || !quality.totalVideoFrames)) {
      throw Error('video stalled');
    }
    if (media) {
      media.pause();
      const seek = new Promise(resolve => media.addEventListener('seeked', resolve, { once: true }));
      media.currentTime = 0.5;
      await seek;
      if (!media.paused || Math.abs(media.currentTime - 0.5) > 0.05) throw Error('seek failed at ' + media.currentTime);
    }
    return {
      chainMs: median(chain), timeoutMs: +median(samples).toFixed(2), calls,
      frames: quality?.totalVideoFrames, dropped: quality?.droppedVideoFrames,
    };
  }, youtube);
  if (version === 'current') {
    await page.evaluate(async () => {
      const media = document.querySelector('video');
      if (media) await media.play();
      document.body.style.height = '300vh';
      window.delivered = [];
      for (const type of ['pointerdown', 'keydown', 'wheel', 'scroll']) {
        document.addEventListener(type, () => setTimeout(() => delivered.push(type), 0),
          { passive: true, once: true });
      }
      window.busyTimer = setInterval(() => {}, 1);
    });
    await page.waitForTimeout(300);
    await page.mouse.click(20, 20);
    await page.keyboard.press('a');
    await page.mouse.wheel(0, 350);
    await page.waitForFunction(() => delivered.length === 4 && scrollY > 0, null, { timeout: 3000 });
    await page.evaluate(() => clearInterval(busyTimer));
  }
  assert.deepEqual(errors, []);
  await page.close();
  return {
    version, mode: youtube ? 'video' : 'web',
    idleStyles: end.RecalcStyleCount - start.RecalcStyleCount,
    idleTaskMs: +((end.TaskDuration - start.TaskDuration) * 1000).toFixed(2),
    ...results,
  };
}

try {
  console.log('Chromium', browser.version());
  for (const youtube of [true, false]) {
    for (const version of Object.keys(versions)) console.log(await measure(version, youtube));
  }
} finally {
  await browser.close();
}
