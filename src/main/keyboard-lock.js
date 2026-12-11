const KEYBOARD_LOCK_KEYS = Object.freeze(["capsLock", "numLock"]);
const KEYBOARD_LOCK_KEY_SET = new Set(KEYBOARD_LOCK_KEYS);

function normalizeKeyboardLockKey(key) {
  return KEYBOARD_LOCK_KEY_SET.has(key) ? key : "";
}

function createKeyboardLockSnapshot(key, enabled, options = {}) {
  const safeKey = normalizeKeyboardLockKey(key);
  if (!safeKey) {
    throw new Error(`Unsupported keyboard lock key: ${key}`);
  }

  const now = typeof options.now === "function" ? options.now : Date.now;
  return {
    key: safeKey,
    enabled: Boolean(enabled),
    changedAt: Number(now()),
    initial: Boolean(options.initial)
  };
}

function createKeyboardLockStateTracker(options = {}) {
  const readLockState = options.readLockState;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const keys = Array.isArray(options.keys) ? options.keys.map(normalizeKeyboardLockKey).filter(Boolean) : KEYBOARD_LOCK_KEYS;
  const previous = new Map();

  if (typeof readLockState !== "function") {
    throw new Error("readLockState is required.");
  }

  function readSnapshot(key, initial) {
    const enabled = Boolean(readLockState(key));
    previous.set(key, enabled);
    return createKeyboardLockSnapshot(key, enabled, { now, initial });
  }

  function prime() {
    return keys.map((key) => readSnapshot(key, true));
  }

  function poll() {
    const changes = [];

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
function createKeyboardLockMonitor(options = {}) {
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const emitSnapshot = typeof options.emitSnapshot === "function" ? options.emitSnapshot : () => {};
  const now = typeof options.now === "function" ? options.now : Date.now;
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
    let latest = {};
    const tracker = createKeyboardLockStateTracker({ readLockState: (key) => Boolean(latest[key]), now });
    let primed = false;

    source.start((value) => {
      latest = value || {};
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
    source.stop();
  }

  return {
    start,
    stop
  };
}

module.exports = {
  KEYBOARD_LOCK_KEYS,
  createKeyboardLockMonitor,
  createKeyboardLockSnapshot,
  createKeyboardLockStateTracker,
  normalizeKeyboardLockKey
};
