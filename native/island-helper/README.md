# island-helper

One event-driven native sidecar for Dynamic Island for Windows. It replaced the
four resident PowerShell helpers (`src/main/native-*-helper.ps1`), the 1 s
`powershell.exe` privacy poll, the `tasklist.exe` probe for NetEase and koffi's
`GetKeyState`; those are gone. The app's client is `src/main/native/sidecar.ts`.

- Rust, `windows` 0.61 (WinRT + Win32), `serde_json`. No runtime, no .NET.
- Release exe ≈ 1.7 MB (LTO, `opt-level = "s"`, `panic = "abort"`, stripped); about 1.4 MB of it is the
  bundled SQLite and zstd code used by the `agents` topic (355 KB before it).
- Measured on the dev machine (Windows 11 build 26300), `Get-Process`, idle 30 s:

  | subscribed topics                                     | working set | private | CPU / 30 s |
  |-------------------------------------------------------|-------------|---------|------------|
  | media, clipboard, privacy, taskbar, keyboard, process | 19.6 MB     | 3.0 MB  | ~0.1 s     |
  | all of the above + gpu, disk (system monitor open)    | 24.5 MB     | 7.7 MB  | ~0.08 s *  |

  \* after a one-off ~0.2 s when the PDH query is opened.

## Build and test

```powershell
cd native/island-helper
cargo build --release      # target/release/island-helper.exe
cargo test                 # pure logic: protocol, privacy, gpu, taskbar, media, clipboard, agents (property tests replay with PROP_SEED=<n>)
cargo test --release -- --ignored --nocapture   # live diagnostics: PDH instances, SMTC sessions
```

The exe uses the Windows GUI subsystem (`windows_subsystem = "windows"`), so no
console host is attached when the app starts it. It still speaks over the
stdio pipes it is given; started from a terminal it prints nothing. Piping
into it (`'{"id":1,"cmd":"ping"}' | .\island-helper.exe`) shows the `hello`
line, but it exits as soon as stdin closes, usually before answering. For a
longer session use `createSidecar` from `src/main/native/sidecar.ts`, as the
last test in `tests/sidecar.test.ts` does.

## Process model

| thread  | role |
|---------|------|
| main    | Win32 message loop: a message-only window (clipboard listener, timers, app messages), a hidden top-level window that only receives the `TaskbarCreated` broadcast (message-only windows never get broadcasts), and the out-of-context WinEvent hooks |
| stdout  | the only writer; every line comes through one mpsc channel, flushed per line. A write error (parent gone) exits the process |
| stdin   | command reader; **EOF exits the process immediately**, so the helper never outlives the app |
| media   | owns every SMTC (WinRT) object; SMTC event handlers only post to its channel |
| agents  | started on the first `agents` subscribe or `agents.configure`; while subscribed it polls the agent collectors every `pollIntervalMs` and owns the optional webhook listener (its own thread); unsubscribed, it blocks on its channel and holds no state |
| privacy | COM MTA thread: waits on `RegNotifyChangeKeyValue` and on a signal raised by the WASAPI (microphone) and MF sensor-activity (camera) callbacks; all COM calls happen here, callbacks only set flags |

Win32/WinRT failures never panic: they are reported as `log` lines and the
helper keeps running.

## Protocol (version 1)

JSON Lines over stdio, UTF-8, one object per line.

### Output

```jsonc
{"t":"hello","v":{"protocol":1,"version":"0.1.0","topics":["media","clipboard","privacy","taskbar","gpu","disk","keyboard","process","agents"],"pid":1234}}
{"t":"<topic>","v":{...}}                                 // topic value
{"t":"result","id":<id>,"ok":true|false, ...}             // answer to a command
{"t":"log","v":{"level":"warn","topic":"media","error":"..."}}
```

`hello` is always the first line. The JS side should check `protocol === 1`.

### Commands

| command | answer |
|---|---|
| `{"id":1,"cmd":"subscribe","topics":["media","gpu"]}` | `{"t":"result","id":1,"ok":true}`, then the **current state of each topic** (forced, even if unchanged). Unknown names come back as `"unknownTopics":[...]` (still `ok:true`). |
| `{"id":2,"cmd":"unsubscribe","topics":["gpu"]}` | `{"t":"result","id":2,"ok":true}`; the topic's timers/hooks/listeners stop. |
| `{"id":3,"cmd":"media.control","action":"toggle-play"\|"previous-track"\|"next-track"\|"seek","positionSeconds":42}` | see [media.control](#mediacontrol) |
| `{"id":5,"cmd":"media.key","action":"toggle-play"\|"previous-track"\|"next-track"}` | sends the media key straight away (no SMTC lookup): `{"t":"result","id":5,"ok":true,"action":"toggle-play","available":true,"active":true,"transport":"media-key"}`; other actions answer `ok:false`. The app uses it for NetEase Cloud Music, which reacts to media keys more reliably than to SMTC commands. |
| `{"id":4,"cmd":"ping"}` | `{"t":"result","id":4,"ok":true,"pong":true}` |
| anything else | `{"t":"result","id":..,"ok":false,"error":"unknown command: ..."}` |

`id` is echoed back verbatim (number or string). A line that is not a JSON
object gets a `log` warning (topic `protocol`) and no result.

Every topic is **off until subscribed**. A topic message is emitted only when
its value changed (compared without `updatedAt`), except where noted below.

## Topics

Field names match what the PowerShell helpers emitted, so the existing JS
normalizers keep working.

### `media`

Source: `GlobalSystemMediaTransportControlsSessionManager` (SMTC). Tracks the
current session through `CurrentSessionChanged`/`SessionsChanged` and listens to
`MediaPropertiesChanged`, `PlaybackInfoChanged` and `TimelinePropertiesChanged`
on it, re-attaching when the session changes.

```jsonc
// a session
{"available":true,"active":true,"playing":true,"status":"Playing","title":"..","artist":"..",
 "albumArtist":"","albumTitle":"..","genres":[],"sourceApp":"Spotify.exe",
 "source":"windows-media-session","transport":"native-gsmtc-helper","controllable":true,
 "durationSeconds":180,"positionSeconds":42,"updatedAt":1796904661063}
// manager ready, no session
{"available":true,"active":false,"nativeUnavailable":false,"error":"","source":"windows-media-session","transport":"native-gsmtc-helper","updatedAt":..}
// manager unavailable (retried every 5 s while subscribed)
{"available":false,"active":false,"nativeUnavailable":true,"error":"<message>",...}
```

Same semantics as `Get-MediaSnapshot`: `active` = a non-blank title or artist
and status Playing/Paused/Changing; seconds use .NET banker's rounding, clamped
at 0.

Re-reads (because some apps never fire events, and a state change that races
our handler attachment is otherwise lost):
- every **2 s while playing** (timeline + playback status);
- every **5 s while a session exists but is not playing**, which also re-checks
  `GetCurrentSession()` by COM identity and re-attaches if it moved;
- once **500 ms after attaching** to a new session.

Chromium-based players only publish the timeline on play/pause/seek, so
`positionSeconds` can stay constant while playing; extrapolate on the JS side
(the PowerShell helper behaved the same).

### `media.control`

```jsonc
{"t":"result","id":3,"ok":true,"action":"seek","available":true,"active":true,
 "transport":"native-gsmtc-helper","requestedPositionTicks":420000000,"updatedAt":..}
```

- `seek` clamping is copied from `Invoke-MediaCommand`: round `positionSeconds`
  (banker's), add `StartTime`, clamp into `[MinSeekTime, MaxSeekTime]`; when
  both are 0 use `[StartTime, EndTime]`; when max < min use `EndTime` as max.
- Failures: `ok:false`, `active:false`, `error` (`"Unsupported media command."`
  for unknown actions).
- **No session**: `toggle-play` / `previous-track` / `next-track` fall back to
  `SendInput` media keys (VK 0xB3 / 0xB1 / 0xB0, key up after 36 ms) and answer
  with `"transport":"media-key"`. `seek` answers `ok:false`,
  `"available":false`, `"error":"No active media session."`.

### `clipboard`

`AddClipboardFormatListener` on the message-only window, active only while
subscribed. The clipboard is read **50 ms after** `WM_CLIPBOARDUPDATE`: OLE
writers (`OleSetClipboard` + `OleFlushClipboard`) reopen the clipboard right
after the update, and opening it first can make the writer's flush fail. The
delay also coalesces the empty-then-set double update most writers produce.
`OpenClipboard` is retried 5× 20 ms, and once more 150 ms later.

```jsonc
{"text":"copied text","sequence":121,"transport":"win32-clipboard-listener","updatedAt":..}
{"excluded":true,"sequence":144,"transport":"win32-clipboard-listener","updatedAt":..}
{"initial":true,"sequence":109,"transport":"win32-clipboard-listener","updatedAt":..}   // on subscribe
```

- `excluded:true` (text is **not** read) when the clipboard carries
  `ExcludeClipboardContentFromMonitorProcessing` or `Clipboard Viewer Ignore`,
  or `CanIncludeInClipboardHistory` with DWORD 0.
- Whitespace-only or empty text is not reported (as in the PowerShell helper).
- One message per clipboard change (`GetClipboardSequenceNumber`). Identical
  text copied again is a new change and **is** reported; duplicate/prompt policy
  stays in JS.
- The subscribe-time state has no `text`, on purpose: reporting what was
  already on the clipboard would make the app prompt for it at startup. JS
  should ignore messages without `text`/`excluded`.

### `privacy`

The shape the old PowerShell query produced, so `normalizePrivacySnapshot`
(`src/main/privacy.ts`) consumes it unchanged:

```jsonc
{"available":true,"active":true,"activeKinds":["microphone","camera"],
 "items":[{"kind":"microphone","app":"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe","startedAt":134413796652260873},
          {"kind":"camera","app":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsCamera_..._8wekyb3d8bbwe\\WindowsCamera.exe","startedAt":134413796599441612}]}
```

Three sources, merged:

| kind | source | `app` | `startedAt` |
|---|---|---|---|
| microphone | **WASAPI capture sessions**: every active `eCapture` endpoint's `IAudioSessionManager2`; a session in `AudioSessionStateActive` = in use. The system-sounds session and pid 0 are skipped. | full image path of the session's process | FILETIME when first seen active |
| camera | **`MFCreateSensorActivityMonitor`** (Windows 10 2004+): processes whose `IMFSensorProcessActivity` streaming state is TRUE, on any camera | full image path | FILETIME when first seen streaming |
| all three | **HKCU ConsentStore** (the old logic, unchanged): every key under `...\CapabilityAccessManager\ConsentStore\{microphone,webcam,location}` (packaged apps and `NonPackaged`, recursively); active when `LastUsedTimeStart > 0` and (`LastUsedTimeStop == 0` or it stopped ≤ 5 s ago, the linger) | key name (`C:#Program Files#app.exe` or a package family name) | `LastUsedTimeStart` |

Why three: on current Windows 11 builds (verified on 26300) microphone and
webcam use is **no longer written** to `LastUsedTimeStart/Stop` (the keys carry
`PersistedInDatabase`), so the old registry-only logic, PowerShell included,
never saw them. Location still is written there, and older builds still record
all three, so the registry stays as the location source and as a fallback.

Merge rules (pure, unit-tested in `privacy.rs`):
- one live item per (kind, app), case-insensitive, earliest `startedAt` wins
  (an app may capture from several processes or devices, e.g. Chrome);
- a registry entry is dropped when a live item of the same kind is the same
  app: same path (`#` read as `\`), or the live process's **package family
  name** equals the key name (packaged apps);
- items are ordered microphone, camera, location; within a kind live items
  (by `startedAt`, then path) before registry items (registry order);
- `activeKinds` is unique in first-seen order and counts every item; `items`
  is capped at 8; `available` is always `true`.

Live items have **no linger**: they drop out as soon as the session goes
inactive or the camera stops streaming (≈ 0.1–0.4 s). The 5 s linger applies to
registry entries, as before (in practice location).

`app` for a live item is `QueryFullProcessImageNameW`; if the process cannot be
opened, the exe name from a Toolhelp snapshot, else `PID <n>`. The JS
`displayName` (last path segment) therefore shows e.g. `WindowsCamera.exe`.

Event-driven, all on the privacy thread (an MTA, which WASAPI session
notifications require):
- **microphone**: `IMMNotificationClient` (endpoint added/removed/state),
  `IAudioSessionNotification` (session created, per endpoint) and
  `IAudioSessionEvents` (`OnStateChanged`/`OnSessionDisconnected`, per
  session). Callbacks only raise a flag; the thread then re-enumerates the
  sessions, registering on new ones *before* reading their state so no
  transition is lost. Volume/name/property events are ignored.
- **camera**: the monitor's `OnActivitiesReport` stores the streaming pids and
  raises a flag. Its first report arrives right after `Start`, so a camera
  already in use shows up in the subscribe-time state.
- **registry**: `RegNotifyChangeKeyValue` on the ConsentStore subtree
  (`REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_CHANGE_LAST_SET`), re-armed before each
  read, plus a timer when a linger window is open. If notification setup fails
  it polls every 1 s instead (logged once).

Idle with `privacy` subscribed: no wakeups, 0.000 s CPU over 30 s.

Lifecycle and failures (never a panic; each distinct error is logged once as
`{"t":"log","v":{"level":"warn","topic":"privacy",...}}`):
- everything is created on subscribe and released on unsubscribe;
- a live source that fails to start or to scan is retried after 5 s, doubling
  to 5 min, while the registry keeps answering for its kind;
- `OnSessionDisconnected` with `ServerShutdown`/`SessionLogoff`/
  `SessionDisconnected` (audio service stopped, RDP) rebuilds the microphone
  tracker 5 s later;
- `MFStartup`, `MFShutdown` and `MFCreateSensorActivityMonitor` are resolved
  with `LoadLibraryExW`/`GetProcAddress`, so builds without them (pre-2004, N
  editions without the Media Feature Pack) still load the helper; the camera
  then logs once and uses the registry only.

Caveats: a process that keeps a capture session active while muted (most
call apps) counts as in use, as it does for the Windows indicator. Camera use
that bypasses the Frame Server (some legacy DirectShow drivers) is only seen
through the registry fallback.

Test hook: `ISLAND_HELPER_CONSENT_STORE` (HKCU-relative path) points the
registry watcher at another key, so the watch and linger logic can be
exercised without writing to the real store. The live sources are not
affected by it.

Verified live on build 26300: an MCI `record` (`winmm` `mciSendString`) from
`powershell.exe` → microphone active within the capture, inactive at `stop`;
the Camera app → camera active while previewing, inactive ≈ 0.4 s after the
process exits; both at once; both already in use at subscribe;
unsubscribe/resubscribe; and the registry location linger through the test
hook.

### `taskbar`

Same output as the old `native-taskbar-helper.ps1`:

```jsonc
{"left":552,"right":728,"top":912,"bottom":953,"width":176,"visible":true}   // ReBarWindow32 in Shell_TrayWnd
{"available":false,"visible":true}                                          // no rebar (explorer restarting)
```

`visible:false` uses the same rule as `Get-TaskbarHidden`: an auto-hide bar has
retracted to within 2 px of the monitor's bottom, or a non-shell foreground
window covers the taskbar's whole monitor (±2 px; a maximized window stops at
the work area and does not count).

Driven by out-of-context WinEvent hooks (`WINEVENT_OUTOFCONTEXT |
WINEVENT_SKIPOWNPROCESS`):
- `EVENT_SYSTEM_FOREGROUND`, global;
- `EVENT_OBJECT_LOCATIONCHANGE`, filtered **by process** at the OS level: one
  hook for explorer, one for the current foreground process (re-hooked when the
  foreground changes). Events from other processes are never delivered. The
  callback then ignores everything except whole-window events
  (`OBJID_WINDOW`/`CHILDID_SELF`) for the tray, its children (rebar) and the
  foreground window.

Changes are coalesced into one probe per 50 ms. A 2 s safety re-check also
re-finds the tray, and `TaskbarCreated` re-finds it after an explorer restart.

Coordinates are **DPI-virtualized**: the exe has no DPI-awareness manifest,
exactly like `powershell.exe`, so the numbers match the old helper's. Don't add
a DPI-aware manifest without adapting the JS side.

### `gpu`

PDH `PdhAddEnglishCounterW("\GPU Engine(*)\Utilization Percentage")`, which is
locale-independent. Sums the instances whose name contains `engtype_`, rounds
(banker's) and clamps to 0–100, like `Get-GpuPercent`. Read errors report 0, as
before.

`{"gpuPercent":12}`: every 1.5 s while subscribed, **emitted even if
unchanged**. The first value comes ~250 ms after subscribing (rate counters need
two samples). The PDH query is closed on unsubscribe.

### `disk`

Every 5 s while subscribed (emitted on change; bytes change often):
`GetLogicalDrives` + `GetDriveTypeW` (`DRIVE_FIXED` only),
`GetDiskFreeSpaceExW` (total size and total free bytes), and
`GetVolumeInformationW` (label).

`{"disks":[{"name":"C:","label":"System","size":377958166528,"free":262298271744}]}`:
raw bytes, sorted by drive letter, like `Get-DiskItems`. Always an array.

### `keyboard`

`GetKeyState(VK_CAPITAL) & 1` and `GetKeyState(VK_NUMLOCK) & 1`, every 150 ms
on the message-loop thread, emitted on change: `{"capsLock":false,"numLock":true}`.
Verified to update while the helper is in the background: a Caps Lock toggled
from another process showed up within ~100 ms.

### `process`

While subscribed: a Toolhelp32 snapshot every 5 s, plus one whenever the media
`sourceApp` changes, looking for `cloudmusic.exe` (case-insensitive).
`exePath` comes from `QueryFullProcessImageNameW` (the first readable
instance; empty when not running).

`{"cloudmusic":true,"exePath":"C:\\...\\CloudMusic\\cloudmusic.exe"}`

### `agents`

What the AI coding agents on this machine are doing. The collectors, merge
step and webhook come from [agent-island](https://github.com/Catabaka/agent-island)
v0.2.0 (MIT, `src/agents/LICENSE-agent-island`); see `docs/agent-monitor.md`
for the sources. All access is read-only.

While subscribed, every `pollIntervalMs` (default 1500): collect, merge with
webhook pushes, keep finished agents for 90 s, and emit on change (compared
without `updatedAt`):

```jsonc
{"agents":[{"id":"claude:<session>","kind":"claude","title":"...","action":"Bash · cargo test",
  "status":"running|waiting|done|error","startedAt":1765400000000,"updatedAt":1765400005000,
  "finishedAt":null,"cwd":"E:\\work\\x","model":"claude-opus-5-5","source":"jsonl"}],
 "sources":[{"kind":"claude","ok":true,"detail":"1 active"},{"kind":"codex","ok":false,"detail":"... not found"}],
 "updatedAt":1765400005000}
```

`kind` is one of `claude`, `codex`, `t3`, `antigravity`, `deepseek`, `zcode`;
`sources` always lists all six in that order.

`{"id":6,"cmd":"agents.configure","dedupeT3Claude":true,"pollIntervalMs":1500,"webhookPort":47890}`
sets the options (missing or invalid fields keep their defaults: `true`, 1500
clamped to 500–10000, `0` = webhook off) and answers
`{"t":"result","id":6,"ok":true,"pollIntervalMs":1500,"webhook":"listening on 127.0.0.1:47890"}`
(or `"off"`, `"idle"` while not subscribed, `"port N unavailable"`). The app
sends it again after every helper restart. The webhook (`POST /api/event`,
`GET /api/health`) runs only while the topic is subscribed and the port is set;
a pushed event is published at once instead of on the next poll.
