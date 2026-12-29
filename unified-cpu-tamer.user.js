// ==UserScript==
// @name                Unified CPU Tamer
// @namespace           https://github.com/nauraafii/unified-cpu-tamper
// @version             1.2.0
// @description         Batches sustained fast intervals on demand and paces recursive YouTube timers during playback. Preserves native animation frames.
// @author              nauraafii (adapted from CY Fung's CPU Tamers)
// @license             MIT
// @homepageURL         https://github.com/nauraafii/unified-cpu-tamper
// @supportURL          https://github.com/nauraafii/unified-cpu-tamper/issues
// @downloadURL         https://raw.githubusercontent.com/nauraafii/unified-cpu-tamper/main/unified-cpu-tamer.user.js
// @updateURL           https://raw.githubusercontent.com/nauraafii/unified-cpu-tamper/main/unified-cpu-tamer.user.js
// @match               https://*/*
// @match               http://*/*
// @exclude             /^https?:\/\/\S+\.(txt|png|jpg|jpeg|gif|xml|svg|manifest|log|ini)[^/]*$/
// @run-at              document-start
// @inject-into         page
// @sandbox             raw
// @grant               none
// @unwrap
// @allFrames           true
// ==/UserScript==

// Adapted from CY Fung's MIT-licensed YouTube CPU Tamer & Web CPU Tamer.
((nativeApi) => {
  'use strict';

  // Cross-script / cross-frame compatibility keys
  const MUTEX_KEY = 'nzsxclvflluv';
  const CLEAN_IFRAME_ID = 'vanillajs-iframe-v1';
  const PLAYBACK_TS_KEY = '__j6YiAc__';

  const PLAYBACK_ACTIVE_WINDOW_MS = 800;
  const WATCHDOG_TIMEOUT_MS = 150;
  const FRAME_BACKOFF_MS = 5000;
  const CLEAN_CONTEXT_MAX_RETRIES = 16;
  const IFRAME_CLEANUP_DELAY_MS = 200;

  const WEB_INTERVAL_MS = 8;
  const PLAYBACK_INTERVAL_MS = 16;
  const RAPID_REPEATS = 5;
  const INPUT_GRACE_MS = 200;

  const nativeQueueMicrotask = queueMicrotask;
  const reflectApply = Reflect.apply;

  const isContentScript =
    (typeof window.wrappedJSObject === 'object' &&
      typeof unsafeWindow === 'object' &&
      typeof exportFunction === 'function') ||
    (typeof GM === 'object' && ((GM || 0).info || 0).injectInto === 'content');

  const targetWin =
    typeof window.wrappedJSObject === 'object'
      ? window.wrappedJSObject
      : typeof unsafeWindow === 'object'
        ? unsafeWindow
        : this instanceof Window
          ? this
          : window;

  if (targetWin[MUTEX_KEY]) return;
  targetWin[MUTEX_KEY] = true;

  const NativePromise = (async () => {})().constructor;

  function rethrowAsync(err) {
    nativeQueueMicrotask(() => {
      throw err;
    });
  }

  function installTimerFunctions(timerMap) {
    for (const [name, fn] of Object.entries(timerMap)) {
      if (isContentScript && typeof exportFunction === 'function') {
        exportFunction(fn, targetWin, { defineAs: name, allowCrossOriginArguments: true });
      } else {
        targetWin[name] = fn;
      }
    }
  }

  function isYouTubeTarget() {
    const host = location.hostname;
    if (host === 'www.youtube.com' || host === 'music.youtube.com') return true;
    if (host === 'www.youtube-nocookie.com' && location.pathname.startsWith('/embed/')) return true;
    return false;
  }

  function hasGPUAcceleration() {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (!gl) return false;
      const loseExt = gl.getExtension('WEBGL_lose_context');
      if (loseExt) loseExt.loseContext();
      return true;
    } catch {
      return false;
    }
  }

  // Short numeric delays only. Let the browser handle strings, objects and
  // other conversions exactly once, including Trusted Types enforcement.
  function isFastTimer(callback, delay, limit) {
    return typeof callback === 'function' &&
      (delay === undefined || (typeof delay === 'number' && delay >= 0 && delay < limit));
  }

  function installScheduler(api, playbackActive) {
    const {
      setTimeout: rawTimeout, setInterval: rawInterval,
      clearTimeout: clearTimeoutNative, clearInterval: clearIntervalNative,
      requestAnimationFrame: requestFrame, cancelAnimationFrame: cancelFrame,
    } = api;
    const limit = playbackActive ? PLAYBACK_INTERVAL_MS : WEB_INTERVAL_MS;
    let inputUntil = 0;
    let retryFramesAt = 0;
    const onInput = () => { inputUntil = performance.now() + INPUT_GRACE_MS; };
    for (const type of ['pointerdown', 'keydown', 'wheel', 'scroll', 'touchstart']) {
      document.addEventListener(type, onInput, { capture: true, passive: true });
    }

    document.addEventListener('pointermove', (event) => {
      if (event.buttons) onInput();
    }, { capture: true, passive: true });

    function canBatch(now) {
      return now >= inputUntil && now >= retryFramesAt && !document.hidden && !document.pictureInPictureElement &&
        (!playbackActive || playbackActive());
    }

    // Keep one entry per interval. Deleting before invocation lets callbacks
    // clear themselves or another interval that is still awaiting this frame.
    const pending = new Map();
    let frame = null;
    let watchdog = null;

    function stopWaiting() {
      if (frame !== null) cancelFrame(frame);
      if (watchdog !== null) clearTimeoutNative(watchdog);
      frame = watchdog = null;
    }

    function flush() {
      stopWaiting();
      for (const [id, run] of pending) {
        pending.delete(id);
        try {
          run();
        } catch (err) {
          rethrowAsync(err);
        }
      }
    }

    function onWatchdog() {
      // A CSS-hidden embed can report visible while its frames are suspended.
      retryFramesAt = performance.now() + FRAME_BACKOFF_MS;
      flush();
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && pending.size) flush();
    });

    function forget(id) {
      if (pending.delete(id) && pending.size === 0) stopWaiting();
    }

    function wrapClear(clearNative) {
      return function (id) {
        // Browser timers share a signed long ID space across both clear APIs.
        const key = +id | 0;
        forget(key);
        clearNative(key);
      };
    }

    function setInterval(callback, delay = undefined, ...args) {
      if (!isFastTimer(callback, delay, limit)) return reflectApply(rawInterval, this, arguments);
      let last = -Infinity;
      let streak = 0;
      const run = () => reflectApply(callback, targetWin, args);
      const id = rawInterval(() => {
        const now = performance.now();
        streak = now - last < limit ? streak + 1 : 0;
        last = now;
        if ((streak < RAPID_REPEATS && !pending.has(id)) || !canBatch(now)) {
          forget(id);
          run();
          return;
        }
        if (pending.has(id)) return;
        pending.set(id, run);
        if (frame === null) {
          frame = requestFrame(flush);
          watchdog = rawTimeout(onWatchdog, WATCHDOG_TIMEOUT_MS);
        }
      }, delay);
      return id;
    }

    const wrappers = {
      setInterval,
      clearTimeout: wrapClear(clearTimeoutNative),
      clearInterval: wrapClear(clearIntervalNative),
    };

    if (playbackActive) {
      // A new ID is allocated on each recursion. Track only synchronous
      // self-rescheduling, never independent uses of the same callback.
      let currentCallback = null;
      let depth = 0;
      wrappers.setTimeout = function setTimeout(callback, delay = undefined, ...args) {
        if (!isFastTimer(callback, delay, limit)) return reflectApply(rawTimeout, this, arguments);
        const repeats = callback === currentCallback ? depth + 1 : 0;
        const wait = repeats >= RAPID_REPEATS && canBatch(performance.now()) ? limit : delay;
        return rawTimeout(() => {
          const previous = currentCallback;
          const previousDepth = depth;
          currentCallback = callback;
          depth = repeats;
          try {
            reflectApply(callback, targetWin, args);
          } finally {
            currentCallback = previous;
            depth = previousDepth;
          }
        }, wait);
      };
    }
    installTimerFunctions(wrappers);
  }

  function runYouTubeAnimationFrameTamer() {
    let playbackHostWindow = targetWin;
    targetWin[PLAYBACK_TS_KEY] = 1;

    function updatePlayback({ target, type }) {
      const stopped = type === 'pause' || type === 'ended' || type === 'emptied' ||
        target.paused || target.ended;
      targetWin[PLAYBACK_TS_KEY] = stopped ? 1 : Date.now();
    }
    for (const type of ['playing', 'timeupdate', 'pause', 'ended', 'emptied']) {
      document.addEventListener(type, updatePlayback, true);
    }

    try {
      const topWin =
        isContentScript && window.top && window.top.wrappedJSObject
          ? window.top.wrappedJSObject
          : window.top;
      if (topWin && topWin[PLAYBACK_TS_KEY] >= 1) {
        playbackHostWindow = topWin;
      }
    } catch {}

    const bindTarget = isContentScript ? window : targetWin;

    const acquireCleanContext = async () => {
      let scheduleIframeCleanup = null;
      try {
        let retries = CLEAN_CONTEXT_MAX_RETRIES;
        let frame = document.getElementById(CLEAN_IFRAME_ID);

        if (!frame) {
          frame = document.createElement('iframe');
          frame.id = CLEAN_IFRAME_ID;
          // Avoids empty sandboxed iframe crash in Chromium/Brave
          const blobURL =
            typeof webkitCancelAnimationFrame === 'function' && typeof kagi === 'undefined'
              ? (frame.src = URL.createObjectURL(new Blob([], { type: 'text/html' })))
              : null;
          frame.sandbox = 'allow-same-origin';

          const container = document.createElement('noscript');
          container.appendChild(frame);

          while (!document.documentElement && retries-- > 0) {
            await new NativePromise(nativeApi.requestAnimationFrame);
          }
          const root = document.documentElement;
          if (!root) return null;

          root.appendChild(container);
          if (blobURL) NativePromise.resolve().then(() => URL.revokeObjectURL(blobURL));

          scheduleIframeCleanup = (cleanSetTimeout) => {
            let removed = false;
            const cleanup = () => {
              if (removed) return;
              removed = true;
              window.removeEventListener('DOMContentLoaded', cleanup, false);
              if (cleanSetTimeout) cleanSetTimeout(() => container.remove(), IFRAME_CLEANUP_DELAY_MS);
              else container.remove();
            };
            if (!cleanSetTimeout || document.readyState !== 'loading') cleanup();
            else window.addEventListener('DOMContentLoaded', cleanup, false);
          };
        }

        retries = CLEAN_CONTEXT_MAX_RETRIES;
        while (!frame.contentWindow && retries-- > 0) {
          await new NativePromise(nativeApi.requestAnimationFrame);
        }
        const frameWin = frame.contentWindow;
        if (!frameWin) {
          if (scheduleIframeCleanup) scheduleIframeCleanup(null);
          return null;
        }

        const cleanApi = {
          requestAnimationFrame: frameWin.requestAnimationFrame.bind(bindTarget),
          cancelAnimationFrame: frameWin.cancelAnimationFrame.bind(bindTarget),
          setInterval: frameWin.setInterval.bind(bindTarget),
          setTimeout: frameWin.setTimeout.bind(bindTarget),
          clearInterval: frameWin.clearInterval.bind(bindTarget),
          clearTimeout: frameWin.clearTimeout.bind(bindTarget),
        };
        if (scheduleIframeCleanup) {
          NativePromise.resolve(cleanApi.setTimeout).then(scheduleIframeCleanup);
        }
        return cleanApi;
      } catch {
        if (scheduleIframeCleanup) scheduleIframeCleanup(null);
        return null;
      }
    };

    acquireCleanContext().then((ctx) => {
      installScheduler(ctx || nativeApi, () => {
        try {
          return Date.now() - playbackHostWindow[PLAYBACK_TS_KEY] < PLAYBACK_ACTIVE_WINDOW_MS;
        } catch {
          return false;
        }
      });
    });
  }

  if (isYouTubeTarget() && hasGPUAcceleration()) {
    runYouTubeAnimationFrameTamer();
  } else if (window === window.top) {
    // Ordinary child frames may never receive animation frames.
    installScheduler(nativeApi, null);
  }
})({
  setTimeout,
  setInterval,
  requestAnimationFrame,
  clearTimeout,
  clearInterval,
  cancelAnimationFrame,
});
