// Adapters from island-helper topics to what each provider consumes. The
// providers keep their normalizers, dedupe and fallback logic.
//
// The helper only emits when a value changes, so snapshots never go stale by
// age here: they are dropped when the helper goes down (onDown) instead.
import type { Sidecar, SidecarResult, SidecarTopic, SidecarValue } from "./sidecar";
import type { LogStartup } from "../logger";

const MEDIA_TRANSPORT = "native-gsmtc-helper";
const CLIPBOARD_TRANSPORT = "win32-clipboard-listener";

/** A start/stop wrapper around one topic, for providers that only need raw values. */
export function createSidecarTopicSource(sidecar: Sidecar, topic: SidecarTopic) {
  let unsubscribe: (() => void) | undefined;

  return {
    start(onValue: (value: SidecarValue) => void, onDown?: () => void) {
      if (!unsubscribe) {
        unsubscribe = sidecar.subscribe(topic, { onValue, onDown });
      }
      return true;
    },
    stop() {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
}

interface ClipboardListenerOptions {
  sidecar: Sidecar;
  logStartup?: LogStartup;
  onText?: (text: string, transport: string) => void;
  onReady?: () => void;
  onUnavailable?: (reason: string) => void;
  readyTimeoutMs?: number;
}

/** Clipboard listener for clipboard.ts: onText per copy, onReady/onUnavailable as the helper comes and goes. */
export function createSidecarClipboardListener(options: ClipboardListenerOptions) {
  const logStartup = options.logStartup ?? (() => {});
  const onText = options.onText ?? (() => {});
  const onReady = options.onReady ?? (() => {});
  const onUnavailable = options.onUnavailable ?? (() => {});
  const readyTimeoutMs = options.readyTimeoutMs ?? 6000;
  const source = createSidecarTopicSource(options.sidecar, "clipboard");
  let ready = false;
  let started = false;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;

  function clearReadyTimer() {
    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = undefined;
    }
  }

  function handleValue(value: SidecarValue) {
    if (!ready) {
      ready = true;
      clearReadyTimer();
      logStartup("native-clipboard-ready", { transport: value.transport || CLIPBOARD_TRANSPORT });
      onReady();
    }

    if (value.excluded === true) {
      // Password managers mark their copies; the helper did not read the text.
      logStartup("clipboard-excluded", { sequence: value.sequence });
      return;
    }
    if (typeof value.text === "string") {
      onText(value.text, value.transport || CLIPBOARD_TRANSPORT);
    }
  }

  function handleDown() {
    if (!ready) {
      return;
    }
    ready = false;
    logStartup("native-clipboard-unavailable", { reason: "helper-exit" });
    onUnavailable("helper-exit");
  }

  return {
    start() {
      if (started) {
        return true;
      }
      started = true;
      source.start(handleValue, handleDown);
      readyTimer = setTimeout(() => {
        readyTimer = undefined;
        if (!ready) {
          logStartup("native-clipboard-unavailable", { reason: "ready-timeout" });
          onUnavailable("ready-timeout");
        }
      }, readyTimeoutMs);
      return true;
    },
    stop() {
      started = false;
      ready = false;
      clearReadyTimer();
      source.stop();
    },
    get ready() {
      return ready;
    }
  };
}

export interface TaskbarSnapshot {
  available: boolean;
  visible: boolean;
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
  width?: number;
  updatedAt?: number;
  nativeReady?: boolean;
}

export function normalizeTaskbarValue(value: SidecarValue, now = Date.now()): TaskbarSnapshot {
  // Visible unless the helper explicitly says otherwise, so a missing flag never
  // strands the capsules in a hidden state.
  const visible = value.visible !== false;
  if (value.available === false) {
    return { available: false, visible, updatedAt: now };
  }
  return {
    available: true,
    left: Number(value.left),
    right: Number(value.right),
    top: Number(value.top),
    bottom: Number(value.bottom),
    width: Number(value.width),
    visible,
    updatedAt: now
  };
}

/** The taskbar's icon area and visibility, for the window layout. */
export function createSidecarTaskbarWatch(options: { sidecar: Sidecar; onUpdate?: (snapshot: TaskbarSnapshot) => void }) {
  const sidecar = options.sidecar;
  const onUpdate = options.onUpdate ?? (() => {});
  const source = createSidecarTopicSource(sidecar, "taskbar");
  let lastSnapshot: TaskbarSnapshot | undefined;

  function getSnapshot(): TaskbarSnapshot {
    if (!lastSnapshot) {
      return { available: false, visible: true, nativeReady: sidecar.ready };
    }
    return { ...lastSnapshot, nativeReady: true };
  }

  return {
    start() {
      return source.start(
        (value) => {
          lastSnapshot = normalizeTaskbarValue(value);
          onUpdate(getSnapshot());
        },
        () => {
          lastSnapshot = undefined;
          onUpdate(getSnapshot());
        }
      );
    },
    stop() {
      source.stop();
      lastSnapshot = undefined;
    },
    getSnapshot,
    get ready() {
      return sidecar.ready;
    }
  };
}

/** GPU and fixed-disk metrics for system-monitor.ts. */
export function createSidecarSystemProbe(options: { sidecar: Sidecar }) {
  const gpu = createSidecarTopicSource(options.sidecar, "gpu");
  const disk = createSidecarTopicSource(options.sidecar, "disk");
  let gpuPercent: number | undefined;
  let diskItems: unknown[] = [];
  let started = false;
  let gpuNeeded = true;

  function startGpu() {
    gpuPercent = undefined;
    gpu.start((value) => {
      gpuPercent = Math.max(0, Math.min(100, Math.round(Number(value.gpuPercent) || 0)));
    });
  }

  function stopGpu() {
    gpu.stop();
    gpuPercent = undefined;
  }

  return {
    start() {
      started = true;
      gpuNeeded = true;
      startGpu();
      disk.start((value) => {
        diskItems = Array.isArray(value.disks) ? value.disks : [];
      });
      return true;
    },
    stop() {
      started = false;
      stopGpu();
      disk.stop();
      diskItems = [];
    },
    // The helper samples the GPU counters only while subscribed, so pausing the
    // topic while Argus supplies the GPU reading saves that work.
    setGpuNeeded(needed: boolean) {
      if (needed === gpuNeeded) {
        return;
      }
      gpuNeeded = needed;
      if (!started) {
        return;
      }
      if (needed) {
        startGpu();
      } else {
        stopGpu();
      }
    },
    getGpuPercent: () => gpuPercent,
    getDiskItems: () => diskItems
  };
}

// A type alias (not an interface) so it fits the shared MediaControlResult,
// which allows extra fields.
export type MediaControlResult = {
  ok: boolean;
  available: boolean;
  active: boolean;
  action: string;
  transport: string;
  requestedPositionTicks?: number;
  error: string;
};

function toMediaControlResult(result: SidecarResult, action: string, transport: string): MediaControlResult {
  return {
    ok: result.ok === true,
    available: result.transportError ? false : result.available !== false,
    active: result.transportError ? false : result.active !== false,
    action: result.action || action,
    transport: result.transport || transport,
    requestedPositionTicks: result.requestedPositionTicks,
    error: result.error || ""
  };
}

/**
 * The system media session (SMTC) for the media pipeline: snapshot, controls,
 * media keys, and onChange, which drives the pipeline's updates.
 */
export function createSidecarMediaSession(options: { sidecar: Sidecar; logStartup?: LogStartup }) {
  const sidecar = options.sidecar;
  const logStartup = options.logStartup ?? (() => {});
  const source = createSidecarTopicSource(sidecar, "media");
  let lastSnapshot: SidecarValue | undefined;
  let statusLogged = false;
  let changeListener: (() => void) | undefined;

  function notifyChange() {
    try {
      changeListener?.();
    } catch (error) {
      logStartup("native-media-listener-error", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  function start() {
    return source.start(
      (value) => {
        lastSnapshot = value;
        notifyChange();
        if (!statusLogged) {
          statusLogged = true;
          logStartup("native-media-status", {
            status: value.nativeUnavailable ? "unavailable" : "ready",
            transport: MEDIA_TRANSPORT,
            error: value.error || ""
          });
        }
      },
      () => {
        lastSnapshot = undefined;
        notifyChange();
      }
    );
  }

  function getSnapshot() {
    if (!lastSnapshot) {
      // Not ready yet (starting or restarting): no system media for now.
      return {
        available: false,
        active: false,
        nativeUnavailable: true,
        waitingForNative: !sidecar.disabled,
        nativeReady: sidecar.ready,
        source: "windows-media-session",
        transport: MEDIA_TRANSPORT
      };
    }
    return lastSnapshot;
  }

  async function control(action: string, positionSeconds = 0): Promise<MediaControlResult> {
    start();
    const result = await sidecar.request("media.control", {
      action,
      positionSeconds: Math.max(0, Math.round(Number(positionSeconds) || 0))
    });
    return toMediaControlResult(result, action, MEDIA_TRANSPORT);
  }

  async function sendMediaKey(action: string): Promise<MediaControlResult> {
    start();
    const result = await sidecar.request("media.key", { action });
    return toMediaControlResult(result, action, "media-key");
  }

  return {
    start,
    stop() {
      source.stop();
      lastSnapshot = undefined;
    },
    getSnapshot,
    control,
    sendMediaKey,
    /** Called whenever the session snapshot changes; the media pipeline recomputes then instead of polling. */
    onChange(listener: (() => void) | undefined) {
      changeListener = listener;
    },
    get ready() {
      return sidecar.ready;
    }
  };
}
