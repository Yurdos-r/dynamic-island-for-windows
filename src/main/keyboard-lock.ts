import type { KeyboardLockKey, KeyboardLockSnapshot } from "../shared/contracts";
import type { LogStartup } from "./logger";
import { asRecord, type ValueSource } from "./util";

const KEYBOARD_LOCK_KEYS: readonly KeyboardLockKey[] = Object.freeze(["capsLock", "numLock"] as const);
const KEYBOARD_LOCK_KEY_SET: ReadonlySet<string> = new Set(KEYBOARD_LOCK_KEYS);

type Now = () => number;

function normalizeKeyboardLockKey(key: unknown): KeyboardLockKey | "" {
  return typeof key === "string" && KEYBOARD_LOCK_KEY_SET.has(key) ? (key as KeyboardLockKey) : "";
}

function createKeyboardLockSnapshot(key: unknown, enabled: unknown, options: { now?: Now; initial?: boolean } = {}): KeyboardLockSnapshot {
  const safeKey = normalizeKeyboardLockKey(key);
  if (!safeKey) {
    throw new Error(`Unsupported keyboard lock key: ${key}`);
  }

  const now = options.now ?? Date.now;
  return {
    key: safeKey,
    enabled: Boolean(enabled),
    changedAt: Number(now()),
    initial: Boolean(options.initial)
  };
}

interface StateTrackerOptions {
  readLockState: (key: KeyboardLockKey) => unknown;
  now?: Now;
  keys?: unknown[];
}

function createKeyboardLockStateTracker(options: StateTrackerOptions) {
  const readLockState = options.readLockState;
  const now = options.now ?? Date.now;
  const keys: readonly KeyboardLockKey[] = Array.isArray(options.keys)
    ? options.keys.map(normalizeKeyboardLockKey).filter((key): key is KeyboardLockKey => Boolean(key))
    : KEYBOARD_LOCK_KEYS;
  const previous = new Map<KeyboardLockKey, boolean>();

  if (typeof readLockState !== "function") {
    throw new Error("readLockState is required.");
  }

  function readSnapshot(key: KeyboardLockKey, initial: boolean) {
    const enabled = Boolean(readLockState(key));
    previous.set(key, enabled);
    return createKeyboardLockSnapshot(key, enabled, { now, initial });
  }

  function prime() {
    return keys.map((key) => readSnapshot(key, true));
  }

  function poll() {
    const changes: KeyboardLockSnapshot[] = [];

    keys.forEach((key) => {
      const enabled = Boolean(readLockState(key));
      if (!previous.has(key)) {
        previous.set(key, enabled);
        return;
      }

      if (previous.get(key) !== enabled) {
        previous.set(key, enabled);
        changes.push(createKeyboardLockSnapshot(key, enabled, { now, initial: false }));
      }
    });

    return changes;
  }

  return {
    poll,
    prime
  };
}

// Fed by island-helper's keyboard topic ({ capsLock, numLock } on change):
// { start(onValue, onDown), stop() }. The first value only primes the tracker;
// later values become hints when a key actually toggled.
interface KeyboardLockMonitorOptions {
  logStartup?: LogStartup;
  emitSnapshot?: (snapshot: KeyboardLockSnapshot) => void;
  now?: Now;
  source?: ValueSource;
}

function createKeyboardLockMonitor(options: KeyboardLockMonitorOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const emitSnapshot = options.emitSnapshot ?? (() => {});
  const now = options.now ?? Date.now;
  const source = options.source;
  let started = false;

  function start() {
    if (started) {
      return true;
    }

    if (!source) {
      logStartup("keyboard-lock-unavailable", { reason: "no-native-helper" });
      return false;
    }

    started = true;
    let latest: Record<string, unknown> = {};
    const tracker = createKeyboardLockStateTracker({ readLockState: (key) => Boolean(latest[key]), now });
    let primed = false;

    source.start((value) => {
      latest = asRecord(value);
      if (!primed) {
        primed = true;
        const initialSnapshots = tracker.prime();
        logStartup("keyboard-lock-status", {
          available: true,
          capsLock: initialSnapshots.find((snapshot) => snapshot.key === "capsLock")?.enabled,
          numLock: initialSnapshots.find((snapshot) => snapshot.key === "numLock")?.enabled
        });
        return;
      }

      // After a helper restart the forced state is compared with the last one,
      // so only real toggles become hints.
      tracker.poll().forEach(emitSnapshot);
    });
    return true;
  }

  function stop() {
    if (!started) {
      return;
    }

    started = false;
    source?.stop();
  }

  return {
    start,
    stop
  };
}

export {
  KEYBOARD_LOCK_KEYS,
  createKeyboardLockMonitor,
  createKeyboardLockSnapshot,
  createKeyboardLockStateTracker,
  normalizeKeyboardLockKey
};
