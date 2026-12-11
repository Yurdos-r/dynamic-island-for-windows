# Dynamic Island Bridge for BetterNCM

This small BetterNCM plugin connects Dynamic Island for Windows to InfLink-rs inside NetEase Cloud Music.

It reports current song metadata, cover URL, playback state, timeline progress, favorite state, and synced lyrics to the island, then forwards island media commands back through NetEase Cloud Music and `window.InfLinkApi`.

## Requirements

- BetterNCM installed in NetEase Cloud Music.
- InfLink-rs installed and enabled.
- Dynamic Island for Windows running on the same Windows user session.

## Install

Copy this whole `betterncm-dynamic-island-bridge` folder into your BetterNCM plugins directory, then restart NetEase Cloud Music.

When it is loaded, the plugin talks to `http://127.0.0.1:32147/dynamic-island-bridge`.

Dynamic Island for Windows 0.5.0+ protects the local bridge with a per-install token. The app writes `bridge-token.json` into the shared `dynamic-island-bridge` folder, and this plugin sends that token in the `X-Dynamic-Island-Bridge-Token` header. File bridge snapshots/results are v2 payloads and include `bridgeToken`.

If you override the shared folder in the desktop app with `DYNAMIC_ISLAND_BRIDGE_DIR`, make sure BetterNCM can read the same folder. Older plugin versions are intentionally rejected by the desktop app.

## Troubleshooting Lyrics

If the island shows NetEase Cloud Music metadata but no lyrics, make sure the plugin loaded by BetterNCM is this folder's latest version. Dynamic Island for Windows 0.5.0+ requires token-protected bridge payloads, so older plugin builds are ignored by the desktop app. After copying this folder into the BetterNCM plugins directory, restart NetEase Cloud Music and check that `window.DynamicIslandBridge.version` is `0.6.0`.

Supported commands:

- `seek`: calls `window.InfLinkApi.seekTo(positionMs)`.
- `toggle-play`: calls `play()` or `pause()` based on the current InfLink-rs playback state.
- `previous-track`: calls `previous()`.
- `next-track`: calls `next()`.
- `favorite-track`: toggles the current song by clicking NetEase Cloud Music's own player favorite button, with InfLink-rs favorite/like API probing kept as a fallback.
