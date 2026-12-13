# Changelog

## 0.3.0 - 2026-12-13

### Added

- Optional Argus data source for the system monitor (设置 → 系统 → 使用 Argus 数据, off by default). While on and
  the monitor runs, the app keeps one `argus.exe --mcp` process and asks its `get_overview` tool once a second
  (about 1 ms a call, since Argus already samples). CPU, memory and GPU come from Argus, and the card footer shows
  CPU power or temperature and GPU temperature; the helper's GPU sampling pauses meanwhile. Disks stay on the
  built-in reading, since Argus has no per-volume free space. Any failure (not installed or not running, a
  timeout, a stale sample) falls back to the built-in readings for that second.

- Clawd, the pixel crab by 风花叶 (khiqwq/clawd-400, CC BY 4.0, as cropped by agent-island), replaces the status
  dot in the agent capsule and acts out the state: typing, thinking, waiting (hourglass), done (happy skip) or error
  (dizzy). The GIF is only rendered while the capsule shows; it costs about 0.2–0.4 % CPU then.
- 设置 → Agent → Clawd 动作 picks Clawd's clip for each state from agent-island's 25 working clips (4–6 per
  state), with animated previews that exist only while that page is open. The choice is kept in the renderer's
  local storage, like the glass style.

### Changed

- Agent badges show each tool's own icon (Claude, Codex, T3 Code, Antigravity, DeepSeek, ZCode, from agent-island)
  instead of a two-letter monogram.
- The agent card background is nearly opaque, so windows behind it no longer show through the rows.
- 设置 → 系统 drops its footnote and uses slightly tighter rows to fit the new toggle.
- `npm run dev` no longer crashes when Electron locks a file in `.tmp/`: Vite's watcher skips it.

## 0.2.1 - 2026-12-11

### Added

- Agent monitor: the island shows what the AI coding agents on this machine are doing (Claude Code, Codex,
  T3 Code, Antigravity, DeepSeek Harness, ZCode). With no music or privacy capsule up, the idle capsule shows the
  running agent, or "N 个 Agent" and the one waiting for you; a new agent card lists each one with its current
  action, folder, model and elapsed time. On by default, toggled in 设置 → Agent. See `docs/agent-monitor.md`.
- The collectors come from [agent-island](https://github.com/Catabaka/agent-island) v0.2.0 (MIT) and run in
  `island-helper.exe` as the `agents` topic, polled every 1.5 s only while the monitor is on. They are read-only
  and never create files in the agents' folders. About +0.5–0.9 % CPU with agents running; the helper exe grows
  from 355 KB to 1.7 MB (bundled SQLite).
- Optional hook webhook on `127.0.0.1:47890`, off by default, with `scripts/agent-hook.mjs` to forward Claude
  Code hooks. Compared with upstream it does not serve `GET /api/snapshot` (any local program could read your
  task titles from it), answers each connection once and closes it, and frees the port as soon as it is turned
  off.

## 0.2.0 - 2026-12-11

### Performance

- The island page no longer re-renders while idle: unchanged DOM writes are skipped, the hidden system card is not
  updated, and the system capsule tiles no longer animate. Idle renderer + GPU process CPU dropped from about 19% to
  under 1% of a core, and Electron's private memory from 564 MB to 279 MB (see `docs/perf-baseline.md`).
- Hover detection no longer polls the cursor every 32 ms in both windows from startup to exit. It checks every
  500 ms while the island is idle and the pointer is far away, and switches to 32 ms when the pointer comes within
  120 px, the renderer reports pointer activity, or the mode changes. Idle main-process CPU dropped from about
  3–4 % to 1 %.
- The system monitor window only exists in the classic layout with the system monitor on. In the default top-center
  layout, or with the monitor off, its renderer process is no longer kept alive off-screen; it is created and
  closed as those settings change.
- The renderer's 250 ms progress ticker only runs while media is playing and the expanded card (the only place
  the progress bar, time, and lyrics are shown) is open. Before, every tick restarted the progress bar's width
  transition even with the island collapsed, so the renderer laid out about 70 frames a second during playback.
  The position is now computed from the last media update when the card opens. Collapsed playback dropped from
  about 5.2 % to 1.4 % of a core, close to idle.
- The NetEase "is it running" check is cached for 5 s instead of starting `tasklist.exe` on every media poll
  (about 200 processes per minute).
- The NetEase bridge long-polls for commands and pushes snapshots only on change or as a 3 s heartbeat. With the
  0.6.0 plugin, 10 s of playback costs 1 command request and 5 snapshots instead of 45 and 13. The app no longer
  reads `snapshot.json` while HTTP snapshots are arriving, and only polls for file results while a command is
  pending.
- All native data now comes from one event-driven helper, `island-helper.exe` (Rust, in
  `native/island-helper/`), instead of four resident PowerShell processes, a `powershell.exe` started every
  second for the privacy indicator, `tasklist.exe` for NetEase, and koffi for Caps/Num Lock. Idle, the app
  now starts no processes at all (was 233 per minute); with the system monitor on, as in the 0.1.8
  measurement, total private memory is about 186 MB (was 862 MB) and CPU about 1.1 % of one core (was 26 %);
  with the monitor off, about 0.3 %.
- Media updates are event-driven with island-helper: the merged snapshot is recomputed when the system media
  session, the BetterNCM bridge, or NetEase's process state or cache files change, instead of every 300 ms.
  Play/pause reaches the island in about 20 ms instead of up to two 300 ms polls. NetEase's
  cache files and history database are parsed only after NetEase writes them, not several times per poll.

### Changed

- The packaged app ships `resources/bin/island-helper.exe`; `npm run dist:*` builds it with cargo
  (`npm run build:native`). If the helper exits, it is restarted with backoff and the clipboard uses
  Electron polling in the meantime. The PowerShell helpers and the koffi dependency are removed; the
  packaged app no longer contains any `node_modules`.
- BetterNCM bridge plugin 0.6.0. Older plugins keep working; they just poll as before.
- The bridge token is regenerated on every launch.
- `npm run dev` and `npm start` render with the GPU like the packaged app instead of forcing
  `--software-rendering`; `npm run dev:soft` keeps the old software path. Start-with-Windows from a source
  checkout no longer adds `--software-rendering` either (turn it off and on again once to update an existing
  entry).
- The island no longer sets `backdrop-filter` on its shell. The window is transparent, so there is nothing
  behind the island to blur: removing it changes no pixels in any mode or glass style. It also made no
  measurable CPU or memory difference, so this is a cleanup, not a speedup. The glass intensity setting still
  controls the liquid styles' tint; the settings previews and the clipboard delete dialog, which do sit on top
  of other content, keep their blur.
- The main process and preload are bundled with esbuild into `dist-electron/`; the preload imports the shared IPC
  contract instead of a copy.
- `src/main/window/` is six TypeScript modules instead of 23 JavaScript files (config, layout, interaction,
  visibility, surface, window-manager): each window is one "surface" object, and the forwarding composer and
  delegates are gone.
- The whole main process and preload are TypeScript (ES modules, bundled by esbuild); there is no JavaScript left
  in `src/`. One `tsconfig.json` checks the main process, preload and renderer with `strict`, `noUnusedLocals`
  and `noUnusedParameters`. `src/shared/contracts.ts` is the single definition of the IPC channels, the snapshot
  types and the `window.island` API: the preload implements that interface, the main process builds those
  snapshots, and the renderer's global types are derived from it.

### Fixed

- Microphone and camera use are detected again on current Windows 11 builds (verified on 26300), which no
  longer record them in the ConsentStore registry keys the old PowerShell query read. The helper watches
  active audio capture sessions and the camera's sensor activity instead; location still uses the registry.
- Clipboard content that password managers mark as excluded from monitoring
  (`ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory` = 0) is no longer read or
  offered as a clipboard prompt.
- NetEase Cloud Music play/pause/next without the bridge no longer starts a PowerShell per click to send the
  media key.
- The app no longer creates `C:\betterncm` on machines without BetterNCM. It uses BetterNCM's data directory
  (`BETTERNCM_PROFILE`, default `C:\betterncm`) only when it exists, and restricts the bridge folder to the current
  user and SYSTEM.
- Quotes in `data:` cover URLs can no longer break out of the album art's CSS `url()`.

### Security

- The packaged app sets Electron fuses. Other programs running as the same user could previously attach a
  debugger to the running app's main process (Node's inspector, started from outside the process) or run the exe as
  plain Node with `ELECTRON_RUN_AS_NODE`, and so run code with the app's access; both are now disabled, as are
  `--inspect` arguments and `NODE_OPTIONS`. `app.asar` is checked against the hash embedded in the exe, and
  the exe only loads its code from `app.asar`: a modified archive stops the app with "ASAR Integrity
  Violation". `grantFileProtocolExtraPrivileges` stays on, because the island pages are loaded from
  `file://` inside `app.asar`, which needs it; turning it off would mean serving them from a custom protocol.

### Tooling

- `scripts/measure-usage.ps1` and `ISLAND_COUNT_SPAWNS=1` for measuring memory, CPU, and spawned processes.
- `npm run pack:plugin` builds `release/DynamicIslandBridge.plugin` for the GitHub release.
- GitHub Actions CI on Windows, including `cargo fmt --check`, `cargo test` and the helper build; the JS
  tests then also run against the real `island-helper.exe`.

## 0.1.8 - 2026-07-05

### Fixed

- Fixed NetEase Cloud Music synced lyrics not reaching the island when BetterNCM was still loading an older Dynamic Island Bridge plugin package.
- Added file-bridge diagnostics for ignored BetterNCM snapshots, including invalid JSON and missing or invalid `bridgeToken` payloads.
- Updated bridge snapshot dedupe so lyrics that arrive after the media metadata still refresh the renderer.
- Reduced repeated bridge snapshot log spam when HTTP and file bridge transports report the same song.

### Changed

- Added troubleshooting notes for the BetterNCM lyrics bridge.
- Published `DynamicIslandBridge.plugin` as a release asset alongside the Windows installer and portable build.

### Tests

- Added coverage for ignored file-bridge payload diagnostics and bridge runtime lyrics refresh behavior.

## 0.1.7 - 2026-06-29

### Fixed

- Fixed dismissed clipboard prompts not appearing again when the same text is copied after the prompt naturally disappears.
- Moved duplicate clipboard-text policy out of the native PowerShell helper so Windows clipboard update events for the same text still reach the main process.
- Kept fallback polling deduped so unchanged clipboard contents do not repeatedly trigger prompts.

### Tests

- Added coverage for dismissed repeated native clipboard text, fallback polling dedupe, and the native helper duplicate-filter guard.

## 0.1.6 - 2026-06-27

### Fixed

- Disabled opacity-based fade transitions for the main island window to avoid Windows transparent-layered-window redraw failures where the island becomes invisible while the hit area remains active.
- Kept the system monitor window on its existing off-screen parking visibility path.

### Tests

- Added coverage to ensure main-window show/hide no longer fades opacity to zero.

## 0.1.5 - 2026-06-27

### Added

- Confirmed clipboard history is now persisted to the app user data directory and restored after app or system restart.

### Fixed

- Deleting a clipboard history item and clearing clipboard history now update the persisted history file, so removed entries do not return after restart.

### Tests

- Added coverage for clipboard history restoration, durable accepted-item writes, durable deletion, and durable clearing.

## 0.1.4 - 2026-06-25

### Changed

- Privacy indicators now summarize multiple simultaneous permissions together instead of showing only one primary kind.
- Privacy detail text now lists all active permission kinds and their calling apps.

### Fixed

- Fixed the privacy capsule losing secondary active permission app names when camera and microphone were used at the same time.

### Tests

- Added coverage for multi-kind privacy snapshot normalization and combined privacy summary rendering.

## 0.1.3 - 2026-06-23

### Added

- Added lightweight Caps Lock and Num Lock status hints in the main island.
- Added a Settings toggle for keyboard lock hints.

### Fixed

- Fixed the classic-layout system monitor becoming hoverable/clickable but visually invisible.
- Changed the system monitor window hide/show path to park the transparent window off-screen at opacity 1 instead of using `hide()` or `setOpacity()`.
- Restored the right-bottom system monitor position and hit region after layout switches, taskbar visibility changes, and monitor setting changes.
- Reduced system monitor hover blur flicker by keeping the system glass blur stable across idle, hover, and expanded states.

### Tests

- Added coverage for keyboard lock monitoring, renderer hint behavior, settings sanitization, hover behavior, layout restoration, and system window visibility parking.

## 0.1.2 - 2026-06-22

### Changed

- Added threshold coloring for the system monitor tile meters.
- CPU tiles now turn red only for the portion above 70%.
- Memory tiles now keep the normal blue range through 70%, turn the portion above 70% orange, and turn the portion from 85% upward red.
- Added tile-meter tests for the CPU and memory threshold boundaries.

### Fixed

- Fixed memory warning styling so the entire memory metric no longer turns orange when memory usage passes 70%.
- Strengthened threshold tile CSS selectors so warning and alert colors override the default CPU/memory/GPU tile colors reliably.

## 0.1.1 - 2026-06-21

### Changed

- Added Windows installer output alongside the portable build.
- Updated GitHub download copy for installer and portable Windows x64 packages.
- Improved classic-layout system monitor placement near the taskbar.

### Fixed

- Fixed system monitor visibility and taskbar-band alignment in classic layout.
- Hardened local bridge/token handling and packaging paths.
