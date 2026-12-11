# Performance baseline

How to reproduce:

```powershell
npx electron-builder --win dir
$env:ISLAND_COUNT_SPAWNS = "1"; & "release\win-unpacked\Dynamic Island for Windows.exe"
powershell -ExecutionPolicy Bypass -File scripts\measure-usage.ps1 -Label idle -WarmupSeconds 20 -DurationSeconds 150
# exact spawn totals per minute:
Select-String spawn-count "$env:APPDATA\Dynamic Island for Windows\island-startup.log"
```

Private bytes is the better memory figure; working set double-counts shared pages
(the network service shows 272 MB working set but only 13 MB private).

## 0.1.8 (before refactor) — 2026-12-10

Setup: packaged `win-unpacked` build, Electron 42.4.0 with the GPU path (no `--software-rendering`),
default settings (top-center layout, classic glass, system monitor on), nothing playing, NetEase not
installed, high-refresh display (about 165 Hz).

### Process tree, idle, 150 s (`measure-usage.ps1`)

| Process | Distinct PIDs | Avg working set | Avg private | CPU (% of one core) |
|---|---:|---:|---:|---:|
| Electron (all types) | 6 | 994 MB | 564 MB | 25.8 % |
| powershell.exe | 40 | 395 MB | 289 MB | 0.2 %* |
| conhost.exe | 79 | 42 MB | 7 MB | 0 %* |
| tasklist.exe | 44 | 7 MB | 1 MB | 0 %* |
| **Total** | 169 | **1,438 MB** | **862 MB** | **26.0 %** |

\* Short-lived processes exit between samples, so their CPU time is not captured; real CPU is higher.

### Electron processes by type (20 s window)

| Type | Working set | Private | CPU |
|---|---:|---:|---:|
| renderer (island, `index.html`) | 339 MB | 280 MB | 9.5 % |
| GPU process | 162 MB | 146 MB | 9.5 % |
| main | 128 MB | 58 MB | 2.8 % |
| renderer (system monitor, `system.html`) | 85 MB | 31 MB | 0 % |
| utility: network service | 272 MB | 13 MB | 0 % |

### Child process creation (`ISLAND_COUNT_SPAWNS=1`)

| Minute | Total | tasklist.exe | powershell.exe |
|---|---:|---:|---:|
| 1 | 217 | 182 | 35 |
| 2 | 234 | 199 | 35 |
| 3 | 233 | 200 | 33 |

Each of these also starts a `conhost.exe`, so roughly 450 process creations per minute.
Sources: `netease/process-webcmd.js` `isRunning()` on every media poll, and the 1 s privacy poll in `privacy.js`.

These processes exit between samples, so the table above does not include their CPU. Measured per run
(`Start-Process -Wait`, `TotalProcessorTime`, average of 5):

| Command | CPU per run | Runs/min | CPU per minute |
|---|---:|---:|---:|
| privacy query (`powershell -EncodedCommand`) | 1,653 ms | ~35 | ~58 s (≈ 1 core) |
| `tasklist /FI "IMAGENAME eq cloudmusic.exe"` | 28 ms | ~200 | ~5.6 s (≈ 9 % of a core) |
| empty `powershell -Command exit` (reference) | 1,097 ms | — | — |

So the hidden cost of spawned processes is larger than everything the sampler sees.

### Island renderer while idle (Chrome DevTools Protocol, 15 s)

- 1,292 layouts and 1,305 style recalcs in 15 s (about 86 layouts/s); main thread 4.9 % busy.
- 1,795 DOM attribute mutations in 5 s, 1,380 of them on `span.system-tile`
  (`data-level`/`data-active`/`data-warn`/`data-alert`).
- A `width` CSS transition on `.system-meter-bar span` (520 ms, `system.css`) restarts every second.
- Cause: in the top-center layout the system snapshot (1 Hz) goes to the island page. Every snapshot from the
  main process calls `queueSync()`, which re-syncs the **whole** view (`view-sync.ts`) even though the system
  card is not visible. The `width` transition lays out every frame (0.52 s × 165 Hz ≈ 86 layouts/s), and the GPU
  process repaints for it.
- The system monitor page (`system.html`) is idle: 0 layouts.

Not measured yet: a "media playing" scenario.

## After the renderer idle fix — 2026-12-10

Changes: sync code writes the DOM only when a value changed (`app/dom.ts` helpers); the system card's
fields are skipped while the card is hidden; disk rows, card-pager dots, and the privacy strip rebuild only
when their content changes; lyric centering only re-runs when the active line changes; the capsule tiles
no longer transition (`system.css`).

The tile transitions were the biggest cost. A controlled test on the same running instance:

| Condition | Renderer CPU | GPU process CPU |
|---|---:|---:|
| System monitor on, tile transitions on | 6.7 % | 10.6 % |
| System monitor off | 0 % | 0.3 % |
| System monitor on, tile transitions off | 0.5 % | 0.3 % |

Island renderer, CDP, 15 s idle: layouts 1,292 → 15; attribute mutations 1,795 → 15 per 5 s; main thread
busy 4.9 % → 1.4 %; no running transitions.

Process tree, idle, 150 s (same setup as the baseline):

| Process | Avg private | CPU (% of one core) |
|---|---:|---:|
| Electron (all types) | 564 → **279 MB** | 25.8 → **6.9 %** |
| powershell.exe | 289 → 265 MB | — |
| **Total** | 862 → **551 MB** | 26.0 → **7.0 %** |

Spawns are unchanged (about 233/min); the sidecar (Phases 2–3) removes them.

## After the tasklist cache and adaptive hover loop — 2026-12-10

Per process, idle, 60 s:

| Process | CPU before → after |
|---|---:|
| main | 2.7–4.4 % → **1.04 %** |
| GPU process | 0.3 % → 0.49 % |
| island renderer | 0.5 % → 0.36 % |

Spawns per minute: 233 → **62** (tasklist 200 → 11, plus one icacls at startup). The remaining ~50
`powershell.exe` per minute are the privacy query, about one core of hidden CPU, which the sidecar removes.

## After the island-helper sidecar (Phase 3) — 2026-12-11

All native data now comes from one `island-helper.exe` (Rust, `native/island-helper/`): media session,
clipboard, privacy, taskbar, GPU, disks, Caps/Num Lock and the `cloudmusic.exe` check. The four resident
PowerShell helpers, the 1 s privacy query, koffi and tasklist are no longer used (they remain behind
`ISLAND_LEGACY_HELPERS=1` until they are deleted). The helper is a GUI-subsystem exe, so no `conhost.exe`
is attached to it.

Packaged build, idle, default settings (top-center layout, system monitor on), `measure-usage.ps1`:

> **Correction (2026-12-11, Phase 5):** in these runs, and in the Phase 4 run below, the system monitor was
> not actually running. Since the lazy system window (`396336d`) it was only started when the system window's
> renderer became ready, and in the top-center layout that window no longer exists, so the island showed 0 %
> tiles. The figures below are therefore "monitor off". Fixed in Phase 5; see the last section for
> measurements with the monitor running.

| Process | 0.1.8 baseline | Now (120 s / 90 s runs) |
|---|---:|---:|
| Electron (all types), private | 564 MB | **178–193 MB** |
| PowerShell helpers, private | 289 MB | — |
| island-helper.exe, private / working set | — | **2.9 MB / 20 MB** |
| conhost.exe | one per helper | — |
| **Total private** | **862 MB** | **182–196 MB** |
| **Total CPU (% of one core)** | **26 %** | **0.5–1.1 %** |
| island-helper.exe CPU | — | 0.01–0.26 % |
| Processes spawned per minute | **233** | **0** (startup: island-helper once, icacls once) |

Checked on the running app: GPU and per-disk values reach the system card; a normal copy raises the
clipboard prompt while a copy marked `ExcludeClipboardContentFromMonitorProcessing` is reported as
excluded without its text being read or logged; killing `island-helper.exe` switches the clipboard to
Electron polling and clears the privacy indicator, and the helper is back with every subscription
1.2 s later; force-killing the Electron main process ends the helper at once (stdin EOF).

## Event-driven media (Phase 4) — 2026-12-11

With island-helper the merged media snapshot is no longer recomputed every 300 ms. It is recomputed when
the SMTC session changes, when the BetterNCM bridge pushes a snapshot or its last one is about to
expire, when `cloudmusic.exe` starts or stops, and, while it runs, when NetEase writes its cache files
(`fs.watch`) plus every 5 s for its time-based cache windows. NetEase's cache files and SQLite history
are parsed only after they change (keyed on mtime and size, including the `-wal` file); before, while
NetEase ran, `playingList` was parsed and the history database queried several times per 300 ms poll.

Latency on the running app, silent SMTC test session: play → island update 20 ms, pause 2 ms, session
closed 0 ms (before: up to one 300 ms app poll plus one 300 ms helper poll).

Packaged build, idle, 120 s: total CPU **0.31 %** of one core (Phase 3: 0.5–1.1 %), island-helper
0.01 %, total private memory 200 MB, processes spawned after startup: 0 (startup: island-helper and
icacls once each; the tasklist that could still run once before the first process-state value is gone).

After the test session's media enter/exit animation the app's total private memory read 241 MB, with
the GPU process at 133 MB; fresh runs without it read 182–200 MB. That is rendering cost (compositor
memory kept after the animation), left for the backdrop-filter work.

## Phase 5: helpers removed, window modules rewritten, monitor fix — 2026-12-11

The PowerShell helpers and koffi are gone (the packaged app has no `node_modules`; `app.asar` is 2.5 MB and
there is no `app.asar.unpacked`), and the main bundle is 233 KB (314 KB in Phase 3). The system monitor
now starts with the island's renderer, so the top-center island shows live CPU/memory/GPU again.

Packaged build, idle, top-center layout, 120 s / 90 s:

| | 0.1.8 | Monitor on (default) | Monitor off |
|---|---:|---:|---:|
| Total private memory | 862 MB | **186 MB** | 196 MB |
| Total CPU (% of one core) | 26 % | **1.11 %** | 0.30 % |
| island-helper.exe CPU | — | 0.25 % | 0.14 % |
| Processes spawned per minute after startup | 233 | **0** | 0 |

The monitor costs about 0.8 % of a core: Node samples CPU and memory every second and the island redraws its
tiles, and island-helper reads the GPU counters every 1.5 s. island-helper's private memory is 7–8 MB once
the GPU counters have been opened (PDH stays loaded after the monitor is turned off), 3 MB before.

## Phase 6: rendering — 2026-12-11

`npm run dev` / `npm start` now use the GPU path like the packaged build (`npm run dev:soft` keeps
`--software-rendering`), so local measurements match what users run.

The island shell's `backdrop-filter` (blur, saturate, brightness, and the SVG displacement in the liquid-svg
style) was removed. Before removing it, each mode (idle, hover, expanded, clipboard, settings, system, privacy) ×
glass style (classic, liquid-css, liquid-svg) was captured over CDP with all transitions frozen, then again with
the filter disabled, then again with it restored: disabling it changed 0 pixels in every case, because the
transparent window has nothing behind the shell.

Two packaged builds that differ only in that CSS, run through the same sequence (fresh start, 60 s idle, then
the island toggled between idle and expanded every 700 ms over CDP):

| | Before | After |
|---|---:|---:|
| Idle total private memory | 183 MB | 183 MB |
| Idle CPU (% of one core) | 0.94 % | 0.86 % |
| Expand/collapse loop CPU, 4 runs | 54.5 / 55.5 / 55.9 / 56.8 % | 48.3 / 50.9 / 61.7 / 63.3 % |
| Private memory during the loop | 470–530 MB | 470–530 MB |
| 60 s after the loop | 294 MB | 290 MB |

No measurable difference: Chromium evidently does little work for a backdrop filter over transparent pixels.
The change stays as a cleanup. What the loop does show is that the expensive part is the animation itself
(about half a core while the island morphs continuously), and that the GPU process keeps about 100 MB after
animating that it does not return while idle. Real use animates a few times a minute at most.

### Playback with the island collapsed

The first measurement with media playing (a silent SMTC session, island collapsed) showed about 5 % of a core,
against about 1 % idle. A CDP trace found the renderer producing ~70 frames a second: every 250 ms progress
tick wrote the progress bar's `width`, which has a 120 ms width transition, so the bar animated (and forced a
layout) on every frame even though it is only visible in the expanded card. The ticker now runs only while
the card is open, the bar, time, and lyric highlight are only written in that mode, and the position is
advanced from the last media update whenever the UI syncs.

| Collapsed, playing, 40–60 s | Before | After |
|---|---:|---:|
| Renderer frames (3 s trace) | 218 | 6 (the monitor's once-a-second update) |
| Total CPU (% of one core) | 5.2 % | 1.4 % |
| Total private memory | 209 MB | 212 MB |

Opening the card 11 s into a track showed `0:11` on its first frame.

## After the TypeScript conversion — 2026-12-11

The conversion changes no behaviour, so it was checked for regressions rather than gains. The previous
(JavaScript) packaged build and the TypeScript one were run alternately, fresh start, 50 s idle each:

| | JS run 1 | TS run 1 | JS run 2 | TS run 2 |
|---|---:|---:|---:|---:|
| Total CPU (% of one core) | 2.06 % | 1.47 % | 2.50 % | 2.81 % |
| Total private memory | 192 MB | 191 MB | 227 MB | 191 MB |

Same within noise. Absolute CPU was about a point higher than in the Phase 5 runs for both builds: the
machine was busier (island-helper's WinEvent hooks wake for the foreground app's window changes, and the
browser and GPU process share the desktop), which is also why idle readings between 1 % and 2.5 % should be
compared only within one session. Startup still spawns only island-helper.exe and icacls.exe, then nothing.

## Summary

| Idle, packaged, monitor on | 0.1.8 | Now |
|---|---:|---:|
| Total private memory | 862 MB | 185–195 MB |
| Total CPU (% of one core) | 26 % | 1–2.5 % (depends on desktop activity) |
| Resident helper processes | 4 PowerShell | 1 island-helper.exe (8 MB) |
| Processes spawned per minute | 233 | 0 |
| Playback, island collapsed | — | about 1.4 % |

