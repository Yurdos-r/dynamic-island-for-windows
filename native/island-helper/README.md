# island-helper

One event-driven native sidecar for Dynamic Island for Windows. It replaces the
four resident PowerShell helpers (`src/main/native-*-helper.ps1`), the 1 s
`powershell.exe` privacy poll in `src/main/privacy.js`, and the `tasklist.exe`
probe in `src/main/netease/process-webcmd.js`.

- Rust, `windows` 0.61 (WinRT + Win32), `serde_json`. No runtime, no .NET.
- Release exe ≈ 310 KB (LTO, `opt-level = "s"`, `panic = "abort"`, stripped).
- Measured on the dev machine (Windows 11 build 26300), `Get-Process`, idle 30 s:

  | subscribed topics                                     | working set | private | CPU / 30 s |
  |-------------------------------------------------------|-------------|---------|------------|
  | media, clipboard, privacy, taskbar, keyboard, process | 16.6 MB     | 2.4 MB  | ~0.06 s    |
  | all of the above + gpu, disk (system monitor open)    | 21.3 MB     | 6.6 MB  | ~0.03 s *  |

  \* after a one-off ~0.2 s when the PDH query is opened.

## Build and test

```powershell
cd native/island-helper
cargo build --release      # target/release/island-helper.exe
cargo test                 # pure logic: protocol, privacy, gpu, taskbar, media, clipboard
cargo test --release -- --ignored --nocapture   # live diagnostics: PDH instances, SMTC sessions
```

## Process model

| thread  | role |
|---------|------|
| main    | Win32 message loop: a message-only window (clipboard listener, timers, app messages), a hidden top-level window that only receives the `TaskbarCreated` broadcast (message-only windows never get broadcasts), and the out-of-context WinEvent hooks |
| stdout  | the only writer; every line comes through one mpsc channel, flushed per line. A write error (parent gone) exits the process |
| stdin   | command reader; **EOF exits the process immediately**, so the helper never outlives the app |
| media   | owns every SMTC (WinRT) object; SMTC event handlers only post to its channel |
| privacy | waits on `RegNotifyChangeKeyValue` |

Win32/WinRT failures never panic: they are reported as `log` lines and the
helper keeps running.

## Protocol (version 1)

JSON Lines over stdio, UTF-8, one object per line.

### Output

```jsonc
{"t":"hello","v":{"protocol":1,"version":"0.1.0","topics":["media","clipboard","privacy","taskbar","gpu","disk","keyboard","process"],"pid":1234}}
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

Port of `getPrivacyQueryScript` (`src/main/privacy.js`): every key under
`HKCU\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\{microphone,webcam,location}`
(packaged apps and `NonPackaged`, recursively). A key is active when
`LastUsedTimeStart > 0` and (`LastUsedTimeStop == 0` or it stopped ≤ 5 s ago,
the location linger).

```jsonc
{"available":true,"active":true,"activeKinds":["microphone","camera"],
 "items":[{"kind":"microphone","app":"C:#Program Files#app.exe","startedAt":134413786394869416}]}
```

`items` is capped at 8, `activeKinds` is unique in first-seen order, and
`startedAt` is the raw FILETIME, all as before; `normalizePrivacySnapshot`
consumes it unchanged.

Event-driven: `RegNotifyChangeKeyValue` on the ConsentStore subtree
(`REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_CHANGE_LAST_SET`), re-armed before each
read. When a linger window is open, the watcher also wakes when it expires, so
the capability drops out without a registry write. If notification setup fails
it polls every 1 s instead (logged once).

Test hook: `ISLAND_HELPER_CONSENT_STORE` (HKCU-relative path) points the
watcher at another key, so the watch and linger logic can be exercised without
writing to the real store.

> **Caveat found while testing:** on Windows 11 build 26300, microphone and
> webcam use is no longer written to `LastUsedTimeStart/Stop` under the HKCU
> ConsentStore (keys now carry `PersistedInDatabase`); only some location
> entries still are. The old PowerShell script has the same blind spot. A
> durable fix needs different sources (e.g. `IAudioSessionManager2` capture
> sessions for the microphone, `IMFSensorActivityMonitor` for the camera).

### `taskbar`

Same output as `native-taskbar-helper.ps1`:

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
