# Unified CPU Tamer

Single, collision-free Tampermonkey userscript that combines playback-aware YouTube timer throttling with generic web timer micro-scheduling to lower browser CPU and power usage.

Adapted from [CY Fung](https://github.com/cyfung1031)'s MIT-licensed **YouTube CPU Tamer by AnimationFrame** and **Web CPU Tamer** so both can run without colliding on YouTube (`nzsxclvflluv` mutex conflict).

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (on Brave/Chrome MV3, enable **Developer mode** and **Allow User Scripts** in extension details).
2. Remove or disable separate `Web CPU Tamer` / `YouTube CPU Tamer by AnimationFrame` copies to avoid redundancy.
3. Click to install directly:
   **[Install `unified-cpu-tamer.user.js`](https://raw.githubusercontent.com/nauraafii/unified-cpu-tamper/main/unified-cpu-tamer.user.js)**
4. Verify in Tampermonkey **Settings → Sandbox mode** that it stays on **Default** or **Raw** (runs in `MAIN_WORLD`).

## How It Works

| Scope | Scheduling Mode | Mechanism |
| --- | --- | --- |
| YouTube (`www.youtube.com`, `music.youtube.com`, `youtube-nocookie.com/embed/*`) with WebGL | Playback-Aware AnimationFrame | Aligns frequent `setTimeout`/`setInterval` ticks to animation frames only during active playback (`timeupdate` within `800 ms`), backed by an on-demand `150 ms` fallback watchdog (`0` idle wakeups/sec). |
| All other `http(s)` sites (and YouTube without WebGL) | Generic Web Async Scheduler | Defers `setTimeout`/`setInterval`/`requestAnimationFrame` through a `MutationObserver` + `MessageChannel` turn gate. |

## Key Engineering Improvements

- **Zero collision:** Replaces two conflicting scripts with one unified dispatcher sharing the `nzsxclvflluv` guard (exits silently if an older copy is still active).
- **Zero idle wakeups:** Uses an on-demand fallback watchdog instead of a permanent `125 ms` `setInterval`.
- **Clean timer lifecycle:** Always clears native timer IDs alongside deferred state, cancels stale `rAF` handles on watchdog timeout, preserves strict-mode `this === window`, and cleans up the sandboxed iframe on error.
- **No GPU leak:** Immediately releases the WebGL probe context via `WEBGL_lose_context`.

## Excluding Specific Sites

Timer wrapping alters native chained-timer nesting and `rAF` timestamp grouping. If a timing-sensitive web app (browser game, audio/video editor, or live meeting tool) needs raw timing, add its domain under Tampermonkey **Settings → Includes/Excludes → User excludes**.

## Testing

Requires Node.js 20+:

```bash
node --test
```

## License

MIT — see [LICENSE](LICENSE). Original scheduling concepts by CY Fung (MIT).
