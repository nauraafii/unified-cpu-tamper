// ==UserScript==
// @name                Unified CPU Tamer
// @namespace           https://github.com/nauraafii/unified-cpu-tamper
// @version             1.1.0
// @description         Reduces browser CPU and power overhead via dual-mode timer scheduling: playback-aware AnimationFrame throttling on YouTube and lightweight MessageChannel micro-scheduling on all other sites.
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

/*
 * MIT License
 *
 * Adapted and unified from MIT-licensed userscripts by CY Fung:
 * - YouTube CPU Tamer by AnimationFrame (v2026.10.05.0)
 * - Web CPU Tamer (v2026.100.0)
 *
 * Architecture & Key Engineering Notes:
 * 1. Dual-Mode Dispatch:
 *    - YouTube hosts with WebGL acceleration run a playback-aware scheduler
 *      that aligns high-frequency timers to animation frames only during active
 *      media playback (`timeupdate` within PLAYBACK_ACTIVE_WINDOW_MS).
 *    - All other sites (and YouTube when WebGL is unavailable) run a generic
 *      MessageChannel + MutationObserver micro-scheduler.
 * 2. Reliability & Efficiency Improvements:
 *    - Shares the `nzsxclvflluv` mutex key and exits silently on duplicate runs.
 *    - Immediately releases the WebGL probe context via `WEBGL_lose_context`.
 *    - Uses an on-demand fallback watchdog timer (0 idle wakeups/sec).
 *    - Always clears native timer IDs alongside deferred execution markers.
 * 3. Tradeoff Notice:
 *    - Wrapped timers alter native chained-timer nesting and rAF timestamp
 *      grouping. Add domain-specific exclusions in Tampermonkey if an
 *      interactive web app (e.g. game or audio/video editor) requires raw timing.
 */

((nativeTimers) => {
  'use strict';

  // =========================================================================
  // Constants & Environment Detection
  // =========================================================================

  /** External compatibility keys preserved for cross-script / cross-frame coordination */
  const MUTEX_KEY = 'nzsxclvflluv';
  const CLEAN_IFRAME_ID = 'vanillajs-iframe-v1';
  const FRAME_SIGNAL_ID = 'a-f';
  const PLAYBACK_TS_KEY = '__j6YiAc__';

  /** Scheduling & lifecycle timing constants */
  const PLAYBACK_ACTIVE_WINDOW_MS = 800;
  const WATCHDOG_TIMEOUT_MS = 150;
  const CLEAN_CONTEXT_MAX_RETRIES = 16;
  const IFRAME_CLEANUP_DELAY_MS = 200;

  /**
   * Fractional sub-millisecond epsilon for WebIDL `long` timeout coercion.
   * Prevents content-blocker `adjustSetTimeout` scriptlets from misidentifying
   * wrapper timers while WebIDL truncates the fractional part back to integer.
   */
  const DELAY_EPSILON = 2 ** -26;

  const [
    nativeSetTimeout,
    nativeSetInterval,
    nativeRequestAnimationFrame,
    nativeClearTimeout,
    nativeClearInterval,
    nativeCancelAnimationFrame,
  ] = nativeTimers;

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

  /** @type {globalThis.PromiseConstructor} */
  const NativePromise = (async () => {})().constructor;

  /**
   * Rethrows callback errors asynchronously to avoid unhandled rejection noise
   * while preserving normal browser error reporting.
   *
   * @param {unknown} err
   */
  function rethrowAsync(err) {
    nativeQueueMicrotask(() => {
      throw err;
    });
  }

  /**
   * Installs wrapped timer functions into MAIN_WORLD or across Firefox's
   * content-script Xray boundary via `exportFunction`.
   *
   * @param {Record<string, Function>} timerMap
   */
  function installTimerFunctions(timerMap) {
    for (const [name, fn] of Object.entries(timerMap)) {
      if (isContentScript && typeof exportFunction === 'function') {
        exportFunction(fn, targetWin, { defineAs: name, allowCrossOriginArguments: true });
      } else {
        targetWin[name] = fn;
      }
    }
  }

  /** @returns {boolean} */
  function isYouTubeTarget() {
    const host = location.hostname;
    if (host === 'www.youtube.com' || host === 'music.youtube.com') return true;
    if (host === 'www.youtube-nocookie.com' && location.pathname.startsWith('/embed/')) return true;
    return false;
  }

  /** @returns {boolean} */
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

  // =========================================================================
  // Mode A: Generic Web CPU Tamer (MessageChannel + MutationObserver)
  // =========================================================================

  function runWebCPUTamer() {
    let resolveTurn = () => {};
    /** @type {Promise<void>} */
    let currentTurnPromise;

    const resetTurnPromise = () => {
      currentTurnPromise = new NativePromise((resolve) => {
        resolveTurn = resolve;
      });
    };
    resetTurnPromise();

    const sentinelComment = document.createComment('--WebCPUTamer--');
    let toggleCounter = 0;
    /** @type {Promise<void> | null} */
    let scheduledTurnPromise = null;

    function triggerTurnSignal() {
      if (scheduledTurnPromise !== currentTurnPromise) {
        scheduledTurnPromise = currentTurnPromise;
        toggleCounter = (toggleCounter & 7) + 1;
        sentinelComment.data = toggleCounter & 1 ? '++WebCPUTamer++' : '--WebCPUTamer--';
      }
    }

    class MonotonicTimeline {
      constructor() {
        this.startTime = performance.now();
      }
      get currentTime() {
        return performance.now() - this.startTime;
      }
    }

    /** @returns {{ currentTime: number }} */
    function resolveTimeline() {
      let candidate;
      if (typeof DocumentTimeline === 'function') {
        candidate = new DocumentTimeline();
      } else if (typeof Animation === 'function') {
        let AnimationCtor = Animation;
        let rootEl = document.documentElement;
        try {
          if (rootEl) {
            let anim = rootEl.animate(null);
            if (typeof (anim || 0) === 'object' && '_animation' in anim && anim.constructor === Object) {
              anim = anim._animation;
            }
            if (typeof (anim || 0) === 'object' && 'timeline' in anim && typeof anim.constructor === 'function') {
              AnimationCtor = anim.constructor;
            }
          }
          candidate = new AnimationCtor().timeline;
        } catch {
          // Fall back to MonotonicTimeline
        }
      }
      if (!candidate || typeof candidate.currentTime !== 'number' || !Number.isFinite(candidate.currentTime)) {
        return new MonotonicTimeline();
      }
      return candidate;
    }

    const timeline = resolveTimeline();

    let { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      resolveTurn();
      resetTurnPromise();
    };
    const postTurnMessage = port2.postMessage.bind(port2);
    port1 = null;
    port2 = null;

    let observer = new MutationObserver(() => postTurnMessage(true));
    observer.observe(sentinelComment, { characterData: true });
    observer = null;

    /** @type {Set<number>} */
    const activeTimeouts = new Set();
    /** @type {Set<number>} */
    const activeRafIds = new Set();
    activeTimeouts.add = activeRafIds.add = Set.prototype.add;
    activeTimeouts.delete = activeRafIds.delete = Set.prototype.delete;

    /** @param {number} timerId */
    const deferTimerTask = async (timerId) => {
      activeTimeouts.add(timerId);
      if (scheduledTurnPromise !== currentTurnPromise) nativeQueueMicrotask(triggerTurnSignal);
      await currentTurnPromise;
      if (scheduledTurnPromise !== currentTurnPromise) nativeQueueMicrotask(triggerTurnSignal);
      await currentTurnPromise;
    };

    /**
     * @param {number} rafId
     * @param {Promise<void>} pendingTurn
     */
    const deferRafTask = async (rafId, pendingTurn) => {
      activeRafIds.add(rafId);
      await pendingTurn;
    };

    const wrappedSetTimeout = function (callback, delay = void 0, ...args) {
      if (typeof callback !== 'function') return reflectApply(nativeSetTimeout, this, arguments);
      let timerId;
      const runner = function (...cbArgs) {
        const thisArg = this;
        deferTimerTask(timerId)
          .then(() => {
            if (activeTimeouts.delete(timerId)) reflectApply(callback, thisArg, cbArgs);
          })
          .catch(rethrowAsync);
      };
      let normalizedDelay = +delay;
      if (normalizedDelay >= 1) normalizedDelay -= -DELAY_EPSILON;
      timerId = nativeSetTimeout(runner, normalizedDelay, ...args);
      return timerId;
    };

    const wrappedSetInterval = function (callback, delay = void 0, ...args) {
      if (typeof callback !== 'function') return reflectApply(nativeSetInterval, this, arguments);
      let timerId;
      const runner = function (...cbArgs) {
        const thisArg = this;
        deferTimerTask(timerId)
          .then(() => {
            if (activeTimeouts.delete(timerId)) reflectApply(callback, thisArg, cbArgs);
          })
          .catch(rethrowAsync);
      };
      let normalizedDelay = +delay;
      if (normalizedDelay >= 1) normalizedDelay -= -DELAY_EPSILON;
      timerId = nativeSetInterval(runner, normalizedDelay, ...args);
      return timerId;
    };

    const wrappedClearTimeout = function (timerId) {
      activeTimeouts.delete(timerId);
      return nativeClearTimeout(timerId);
    };

    const wrappedClearInterval = function (timerId) {
      activeTimeouts.delete(timerId);
      return nativeClearInterval(timerId);
    };

    const wrappedRequestAnimationFrame = function (callback) {
      if (typeof callback !== 'function') {
        return reflectApply(nativeRequestAnimationFrame, this, arguments);
      }
      let rafId;
      const capturedTurn = currentTurnPromise;
      const runner = function () {
        const cbArgs = arguments;
        const thisArg = this;
        const startTime = timeline.currentTime;
        deferRafTask(rafId, capturedTurn)
          .then(() => {
            cbArgs[0] = cbArgs[0] - (startTime - timeline.currentTime) || cbArgs[0];
            if (activeRafIds.delete(rafId)) reflectApply(callback, thisArg, cbArgs);
          })
          .catch(rethrowAsync);
      };
      if (scheduledTurnPromise !== currentTurnPromise) nativeQueueMicrotask(triggerTurnSignal);
      rafId = nativeRequestAnimationFrame(runner);
      return rafId;
    };

    const wrappedCancelAnimationFrame = function (rafId) {
      activeRafIds.delete(rafId);
      return nativeCancelAnimationFrame(rafId);
    };

    installTimerFunctions({
      setTimeout: wrappedSetTimeout,
      setInterval: wrappedSetInterval,
      clearTimeout: wrappedClearTimeout,
      clearInterval: wrappedClearInterval,
      requestAnimationFrame: wrappedRequestAnimationFrame,
      cancelAnimationFrame: wrappedCancelAnimationFrame,
    });
  }

  // =========================================================================
  // Mode B: YouTube Playback-Aware AnimationFrame Tamer
  // =========================================================================

  function runYouTubeAnimationFrameTamer() {
    const DeferredPromise = (() => {
      let resolveFn;
      let rejectFn;
      const initializer = (resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      };
      return class DeferredPromise extends NativePromise {
        constructor(executor = initializer) {
          super(executor);
          if (executor === initializer) {
            this.resolve = resolveFn;
            this.reject = rejectFn;
          }
        }
      };
    })();

    let playbackHostWindow = targetWin;
    targetWin[PLAYBACK_TS_KEY] = 1;

    document.addEventListener(
      'timeupdate',
      () => {
        targetWin[PLAYBACK_TS_KEY] = Date.now();
      },
      true
    );

    try {
      const topWin =
        isContentScript && window.top && window.top.wrappedJSObject
          ? window.top.wrappedJSObject
          : window.top;
      if (topWin && topWin[PLAYBACK_TS_KEY] >= 1) {
        playbackHostWindow = topWin;
      }
    } catch {
      // Cross-origin parent frame; keep local window reference
    }

    const bindTarget = isContentScript ? window : targetWin;

    /**
     * Acquires pristine timer functions from an isolated same-origin sandboxed
     * iframe to avoid inheriting YouTube's internal monkey-patches.
     */
    const acquireCleanContext = async () => {
      let scheduleIframeCleanup = null;
      try {
        let retries = CLEAN_CONTEXT_MAX_RETRIES;
        let frame = document.getElementById(CLEAN_IFRAME_ID);

        if (!frame) {
          frame = document.createElement('iframe');
          frame.id = CLEAN_IFRAME_ID;
          // Work around a Chromium/Brave crash with empty sandboxed iframes
          const blobURL =
            typeof webkitCancelAnimationFrame === 'function' && typeof kagi === 'undefined'
              ? (frame.src = URL.createObjectURL(new Blob([], { type: 'text/html' })))
              : null;
          frame.sandbox = 'allow-same-origin';

          const container = document.createElement('noscript');
          container.appendChild(frame);

          while (!document.documentElement && retries-- > 0) {
            await new NativePromise(nativeRequestAnimationFrame);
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
          await new NativePromise(nativeRequestAnimationFrame);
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
      const {
        requestAnimationFrame: rawRAF,
        cancelAnimationFrame: rawCAF,
        setTimeout: rawSetTimeout,
        setInterval: rawSetInterval,
        clearTimeout: rawClearTimeout,
        clearInterval: rawClearInterval,
      } = ctx || {
        requestAnimationFrame: nativeRequestAnimationFrame,
        cancelAnimationFrame: nativeCancelAnimationFrame,
        setTimeout: nativeSetTimeout,
        setInterval: nativeSetInterval,
        clearTimeout: nativeClearTimeout,
        clearInterval: nativeClearInterval,
      };

      /** @type {(() => void) | null} */
      let pendingFrameResolve = null;
      /** @type {number | null} */
      let watchdogTimerId = null;
      /** @type {number | null} */
      let pendingRafId = null;

      const frameSignalNode = document.createElementNS('http://www.w3.org/2000/svg', 'axxframe');
      const supportsAnimationSignal = 'onanimationiteration' in frameSignalNode;

      const flushPendingFrame = () => {
        if (watchdogTimerId !== null) {
          rawClearTimeout(watchdogTimerId);
          watchdogTimerId = null;
        }
        if (pendingRafId !== null) {
          rawCAF(pendingRafId);
          pendingRafId = null;
        }
        if (supportsAnimationSignal) {
          frameSignalNode.onanimationiteration = null;
        }
        const resolveFn = pendingFrameResolve;
        pendingFrameResolve = null;
        if (resolveFn) resolveFn();
      };

      const FRAME_SIGNAL_CSS = `
        @keyframes aF1{0%{order:0}100%{order:1}}
        #${FRAME_SIGNAL_ID}[id]{
          visibility:collapse!important;position:fixed!important;display:block!important;top:-100px!important;
          left:-100px!important;margin:0!important;padding:0!important;outline:0!important;border:0!important;
          z-index:-1!important;width:0!important;height:0!important;contain:strict!important;pointer-events:none!important;
          animation:1ms steps(2,jump-none) 0ms infinite alternate forwards running aF1!important
        }
      `;

      let cssSignalReady = false;
      if (supportsAnimationSignal && document.documentElement) {
        try {
          frameSignalNode.id = FRAME_SIGNAL_ID;
          frameSignalNode.onanimationiteration = null;
          if (!document.getElementById(FRAME_SIGNAL_ID)) {
            if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in document) {
              const sheet = new CSSStyleSheet();
              sheet.replaceSync(FRAME_SIGNAL_CSS);
              document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
            } else {
              const style = document.createElement('style');
              style.textContent = FRAME_SIGNAL_CSS;
              (document.head || document.documentElement).appendChild(style);
            }
            document.documentElement.insertBefore(
              frameSignalNode,
              document.documentElement.firstChild
            );
          }
          cssSignalReady = frameSignalNode.isConnected;
        } catch {
          cssSignalReady = false;
        }
      }

      // On-demand frame waiter with bounded fallback watchdog (0 idle wakeups/sec)
      const awaitNextFrame = (resolve) => {
        if (watchdogTimerId !== null) {
          rawClearTimeout(watchdogTimerId);
          watchdogTimerId = null;
        }
        if (pendingRafId !== null) {
          rawCAF(pendingRafId);
          pendingRafId = null;
        }
        pendingFrameResolve = resolve;
        watchdogTimerId = rawSetTimeout(flushPendingFrame, WATCHDOG_TIMEOUT_MS);
        if (cssSignalReady) {
          frameSignalNode.onanimationiteration = flushPendingFrame;
        } else {
          pendingRafId = rawRAF(flushPendingFrame);
        }
      };

      /** @type {any} */
      let primaryFrameGate = { resolved: true };
      /** @type {any} */
      let secondaryFrameGate = { resolved: true };
      let frameSequence = 0;

      const resolveFrameGate = async (gate) => {
        await new NativePromise(awaitNextFrame);
        gate.resolved = true;
        const seq = (frameSequence = (frameSequence & 1073741823) + 1);
        gate.resolve(seq);
        return seq;
      };

      /**
       * Serializes throttled timers onto two alternating animation-frame gates
       * so bursts coalesce cleanly without starving subsequent ticks.
       *
       * @returns {Promise<number>}
       */
      const awaitFrameGate = async () => {
        const pendingPrimary = !primaryFrameGate.resolved ? primaryFrameGate : null;
        const pendingSecondary = !secondaryFrameGate.resolved ? secondaryFrameGate : null;
        let seq = 0;

        if (pendingPrimary && pendingSecondary) {
          const seq1 = await pendingPrimary;
          const seq2 = await pendingSecondary;
          seq = ((seq1 - seq2) & 536870912) === 0 ? seq1 : seq2;
        } else {
          const nextPrimary = !pendingPrimary ? (primaryFrameGate = new DeferredPromise()) : null;
          const nextSecondary = !pendingSecondary ? (secondaryFrameGate = new DeferredPromise()) : null;
          if (pendingSecondary) await pendingSecondary;
          else if (pendingPrimary) await pendingPrimary;
          if (nextPrimary) seq = await resolveFrameGate(nextPrimary);
          if (nextSecondary) seq = await resolveFrameGate(nextSecondary);
        }
        return seq;
      };

      /** @type {Set<number>} */
      const activeTimers = new Set();
      activeTimers.delete = Set.prototype.delete;
      activeTimers.add = Set.prototype.add;

      /**
       * @param {Function} callback
       * @param {unknown[]} cbArgs
       * @param {{ lastRunAt: number, timerId: number, lastFrameSeq: number }} state
       */
      const executeThrottledTimer = async (callback, cbArgs, state) => {
        try {
          const now = Date.now();
          const isPlaybackActive = now - playbackHostWindow[PLAYBACK_TS_KEY] < PLAYBACK_ACTIVE_WINDOW_MS;
          const isFrequentTimer = now - state.lastRunAt < PLAYBACK_ACTIVE_WINDOW_MS;

          if (isPlaybackActive && isFrequentTimer) {
            const id = state.timerId;
            activeTimers.add(id);
            const seq = await awaitFrameGate();
            const stillActive = activeTimers.delete(id);
            if (!stillActive || seq === state.lastFrameSeq) return;
            state.lastFrameSeq = seq;
          }
          state.lastRunAt = now;
          reflectApply(callback, targetWin, cbArgs);
        } catch (err) {
          rethrowAsync(err);
        }
      };

      const createTimerWrapper = (nativeScheduler) => {
        return function (callback, delay = 0, ...args) {
          if (typeof callback !== 'function') return reflectApply(nativeScheduler, this, arguments);
          const state = { lastRunAt: Date.now(), timerId: 0, lastFrameSeq: -1 };
          state.timerId = nativeScheduler(executeThrottledTimer, delay, callback, args, state);
          return state.timerId;
        };
      };

      // Clear both the deferred execution marker and the underlying native timer ID
      const createClearWrapper = (clearNative) => {
        return function (timerId) {
          if (timerId) {
            activeTimers.delete(timerId);
            clearNative(timerId);
          }
        };
      };

      const wrappedSetTimeout = createTimerWrapper(rawSetTimeout);
      const wrappedSetInterval = createTimerWrapper(rawSetInterval);
      const wrappedClearTimeout = createClearWrapper(rawClearTimeout);
      const wrappedClearInterval = createClearWrapper(rawClearInterval);

      try {
        wrappedSetTimeout.toString = rawSetTimeout.toString.bind(rawSetTimeout);
        wrappedSetInterval.toString = rawSetInterval.toString.bind(rawSetInterval);
        wrappedClearTimeout.toString = rawClearTimeout.toString.bind(rawClearTimeout);
        wrappedClearInterval.toString = rawClearInterval.toString.bind(rawClearInterval);
      } catch {
        // Ignore non-configurable toString environments
      }

      installTimerFunctions({
        setTimeout: wrappedSetTimeout,
        setInterval: wrappedSetInterval,
        clearTimeout: wrappedClearTimeout,
        clearInterval: wrappedClearInterval,
      });
    });
  }

  // =========================================================================
  // Entrypoint Dispatch
  // =========================================================================

  if (isYouTubeTarget() && hasGPUAcceleration()) {
    runYouTubeAnimationFrameTamer();
  } else {
    runWebCPUTamer();
  }
})([
  setTimeout,
  setInterval,
  requestAnimationFrame,
  clearTimeout,
  clearInterval,
  cancelAnimationFrame,
]);
