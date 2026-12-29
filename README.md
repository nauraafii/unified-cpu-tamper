# Unified CPU Tamer

A Tampermonkey userscript that reduces repeated work from fast timers while keeping one-off timers and animation frames responsive.

Adapted from [CY Fung](https://github.com/cyfung1031)'s MIT-licensed **YouTube CPU Tamer by AnimationFrame** and **Web CPU Tamer** so both can run without colliding on YouTube (`nzsxclvflluv` mutex conflict).

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (on Brave/Chrome MV3, enable **Developer mode** and **Allow User Scripts** in extension details).
2. Remove or disable separate `Web CPU Tamer` / `YouTube CPU Tamer by AnimationFrame` copies to avoid redundancy.
3. Click to install directly:
   **[Install `unified-cpu-tamer.user.js`](https://raw.githubusercontent.com/nauraafii/unified-cpu-tamper/main/unified-cpu-tamer.user.js)**
4. Verify in Tampermonkey **Settings → Sandbox mode** that it stays on **Default** or **Raw** (runs in `MAIN_WORLD`).

## How It Works

The browser schedules the first ticks of each interval normally. After five consecutive gaps below the applicable threshold, the script delivers at most one pending callback per interval per animation frame. Only function callbacks with an omitted delay or a nonnegative numeric delay below the threshold qualify.

| Scope | Interval threshold | Timeout behavior |
| --- | --- | --- |
| Top-level websites, including YouTube without WebGL | 8 ms | Native scheduling, including nested timer clamping |
| `www.youtube.com`, `music.youtube.com` and `www.youtube-nocookie.com/embed/*` with WebGL | 16 ms during playback | After five direct self-reschedules of the same short callback, request a minimum delay of 16 ms during playback |
| Other child frames | No batching | Native scheduling |

A YouTube `playing` or `timeupdate` event enables pacing for up to 800 ms. Pausing, ending or emptying media clears that signal. A paused seek does not restart it. Hidden documents, picture-in-picture and the first 200 ms after keyboard, pointer, touch, wheel or scroll input bypass additional pacing.

The script leaves page animation frames and their timestamps untouched. A single frame request serves all waiting intervals. A 150 ms watchdog handles stalled frames and suspends pacing for five seconds before retrying. Cancelling the final pending interval clears both handles. There is no permanent CSS animation or background polling loop.

## Compatibility

Coalescing skips intermediate callbacks. A page that counts timer ticks to measure elapsed time may run slowly. If a game, editor or meeting app needs exact callback counts, add its domain under Tampermonkey **Settings → Includes/Excludes → User excludes**.

The browser still schedules native interval ticks. CPU and energy savings depend on the work avoided inside callbacks. Cheap timers can cost more to wrap than they save.

## Testing

Run the deterministic tests with Node.js 20 or later.

```bash
node --test
```

For an optional headless comparison, use a checkout containing commit `3a80cb5`, a Chromium-based browser with WebGL, and FFmpeg with libvpx. Run from the repository root. Replace the executable path for your browser.

```bash
npm install --no-save --package-lock=false --ignore-scripts playwright-core@1.66.1
node scripts/benchmark.mjs /opt/brave.com/brave/brave
```

The comparison runs native scheduling, v1.1.0 and the working copy on intercepted pages. It injects the userscript at document start and plays a generated 640×360, 30 fps WebM clip. It also checks input, scrolling, pause and seek behavior, cancellation and hidden child frames.

- `idleStyles` and `idleTaskMs` measure style recalculations and browser task time over two idle seconds.
- `chainMs` is the median duration of three 100-timeout chains before playback. `timeoutMs` is the median delay of 21 individual zero-delay timers scheduled after animation frames.
- `calls` counts callbacks from a 1 ms interval over one second. `frames` and `dropped` come from the video playback quality API. The total frames depend on how long the preceding timeout samples took.

Timings vary with the browser, refresh rate and system load. These checks do not measure battery life or cover the live YouTube application, extensions or Tampermonkey injection.

## License

MIT — see [LICENSE](LICENSE). Original scheduling concepts by CY Fung (MIT).
