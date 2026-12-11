// Client for native/island-helper (island-helper.exe): one resident process that
// supplies all native data. JSON Lines over stdio; protocol described in
// native/island-helper/README.md.
//
// - The helper is spawned on the first subscribe and re-spawned with exponential
//   backoff (1.2 s doubling to 30 s) if it exits. The backoff resets once a
//   helper has stayed up for a minute.
// - Every topic is off until subscribed. After each `hello` the client
//   subscribes every topic that has listeners, and the helper answers with each
//   topic's current state, so a restart needs nothing from the providers.
// - When the helper goes away each listener's onDown() runs, so providers can
//   drop state that would otherwise stay stuck (a camera indicator, a hidden
//   taskbar).
// - Closing stdin is the shutdown signal: the helper exits on EOF.
import { spawn as nodeSpawn } from "node:child_process";
import readline from "node:readline";

export const SIDECAR_PROTOCOL_VERSION = 1;

export type SidecarTopic = "media" | "clipboard" | "privacy" | "taskbar" | "gpu" | "disk" | "keyboard" | "process" | "agents";

export type SidecarValue = Record<string, any>;

export interface SidecarListener {
  onValue(value: SidecarValue): void;
  onDown?(): void;
}

export interface SidecarResult extends Record<string, any> {
  ok: boolean;
  error?: string;
  /** Set when the command never reached the helper (not running, timed out, exited). */
  transportError?: boolean;
}

type LogStartup = (event: string, details?: unknown) => void;

interface ChildLike {
  pid?: number;
  stdin: NodeJS.WritableStream & { writable?: boolean; on(event: "error", listener: (error: Error) => void): unknown };
  stdout: NodeJS.ReadableStream;
  stderr?: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

type SpawnFn = (command: string, args: string[], options: Record<string, unknown>) => ChildLike;

export interface SidecarOptions {
  exePath: string;
  logStartup?: LogStartup;
  spawn?: SpawnFn;
  helloTimeoutMs?: number;
  minRestartDelayMs?: number;
  maxRestartDelayMs?: number;
  stableAfterMs?: number;
  killTimeoutMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
}

export interface Sidecar {
  start(): boolean;
  stop(): void;
  subscribe(topic: SidecarTopic, listener: SidecarListener): () => void;
  request(cmd: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<SidecarResult>;
  readonly ready: boolean;
  readonly disabled: boolean;
  readonly pid: number | undefined;
}

interface PendingRequest {
  resolve(result: SidecarResult): void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_LOGGED_PARSE_ERRORS = 5;

export function createSidecar(options: SidecarOptions): Sidecar {
  const exePath = options.exePath;
  const logStartup: LogStartup = options.logStartup ?? (() => {});
  const spawn: SpawnFn = options.spawn ?? (nodeSpawn as unknown as SpawnFn);
  const helloTimeoutMs = options.helloTimeoutMs ?? 5000;
  const minRestartDelayMs = options.minRestartDelayMs ?? 1200;
  const maxRestartDelayMs = options.maxRestartDelayMs ?? 30000;
  const stableAfterMs = options.stableAfterMs ?? 60000;
  const killTimeoutMs = options.killTimeoutMs ?? 1500;
  const defaultRequestTimeoutMs = options.requestTimeoutMs ?? 2500;
  const now = options.now ?? Date.now;

  const listeners = new Map<SidecarTopic, Set<SidecarListener>>();
  const lastValues = new Map<SidecarTopic, SidecarValue>();
  const pending = new Map<number, PendingRequest>();
  let child: ChildLike | undefined;
  let lineReader: readline.Interface | undefined;
  let ready = false;
  let stopped = false;
  let disabled = false;
  let readyAt = 0;
  let nextId = 1;
  let restartDelayMs = minRestartDelayMs;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let helloTimer: ReturnType<typeof setTimeout> | undefined;
  let parseErrors = 0;

  function clearTimer(timer: ReturnType<typeof setTimeout> | undefined) {
    if (timer) {
      clearTimeout(timer);
    }
    return undefined;
  }

  function send(message: Record<string, unknown>) {
    if (!child || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (error) {
      logStartup("sidecar-write-failed", { error: errorMessage(error) });
      return false;
    }
  }

  function sendSubscription(cmd: "subscribe" | "unsubscribe", topics: SidecarTopic[]) {
    if (ready && topics.length > 0) {
      send({ id: nextId++, cmd, topics });
    }
  }

  function settlePending(error: string) {
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      pending.delete(id);
      request.resolve({ ok: false, error, transportError: true });
    }
  }

  function forEachListener(topic: SidecarTopic, call: (listener: SidecarListener) => void) {
    // Copy: a listener may unsubscribe from inside its callback.
    for (const listener of [...(listeners.get(topic) ?? [])]) {
      try {
        call(listener);
      } catch (error) {
        logStartup("sidecar-listener-error", { topic, error: errorMessage(error) });
      }
    }
  }

  function handleHello(value: SidecarValue) {
    if (value?.protocol !== SIDECAR_PROTOCOL_VERSION) {
      // A mismatched exe will not fix itself on restart.
      disabled = true;
      logStartup("sidecar-protocol-mismatch", { expected: SIDECAR_PROTOCOL_VERSION, actual: value?.protocol, exePath });
      killChild();
      return;
    }

    helloTimer = clearTimer(helloTimer);
    ready = true;
    readyAt = now();
    logStartup("sidecar-ready", { pid: child?.pid, version: value.version, topics: value.topics });
    sendSubscription("subscribe", [...listeners.keys()]);
  }

  function handleLine(line: string) {
    const text = line.trim();
    if (!text) {
      return;
    }

    let message: any;
    try {
      message = JSON.parse(text);
    } catch {
      message = undefined;
    }
    if (!message || typeof message !== "object" || typeof message.t !== "string") {
      if (parseErrors < MAX_LOGGED_PARSE_ERRORS) {
        parseErrors += 1;
        logStartup("sidecar-parse-error", text.slice(0, 180));
      }
      return;
    }

    if (message.t === "hello") {
      handleHello(message.v);
      return;
    }
    if (!ready) {
      return;
    }

    if (message.t === "result") {
      const request = pending.get(message.id);
      if (request) {
        pending.delete(message.id);
        clearTimeout(request.timer);
        const { t: _t, ...result } = message;
        request.resolve({ ...result, ok: message.ok === true });
      }
      return;
    }

    if (message.t === "log") {
      logStartup("sidecar-log", message.v);
      return;
    }

    const topic = message.t as SidecarTopic;
    if (!listeners.has(topic) || !message.v || typeof message.v !== "object") {
      return;
    }
    lastValues.set(topic, message.v);
    forEachListener(topic, (listener) => listener.onValue(message.v));
  }

  function handleExit(exited: ChildLike, details: Record<string, unknown>) {
    if (child !== exited) {
      return;
    }

    const wasReady = ready;
    const upFor = wasReady ? now() - readyAt : 0;
    child = undefined;
    ready = false;
    helloTimer = clearTimer(helloTimer);
    lineReader?.close();
    lineReader = undefined;
    lastValues.clear();
    settlePending("island-helper exited");

    if (stopped) {
      return;
    }

    logStartup("sidecar-exit", { ...details, wasReady, upForMs: upFor });
    if (wasReady) {
      for (const topic of [...listeners.keys()]) {
        forEachListener(topic, (listener) => listener.onDown?.());
      }
    }
    if (!disabled) {
      scheduleRestart(upFor);
    }
  }

  function scheduleRestart(upForMs: number) {
    if (restartTimer || stopped || disabled) {
      return;
    }
    if (upForMs >= stableAfterMs) {
      restartDelayMs = minRestartDelayMs;
    }
    const delay = restartDelayMs;
    restartDelayMs = Math.min(maxRestartDelayMs, restartDelayMs * 2);
    logStartup("sidecar-restart-scheduled", { delayMs: delay });
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      if (listeners.size > 0) {
        start();
      }
    }, delay);
  }

  function killChild() {
    const target = child;
    if (!target) {
      return;
    }
    try {
      target.kill();
    } catch {
      // Already gone.
    }
  }

  function start(): boolean {
    if (disabled) {
      return false;
    }
    if (child) {
      return true;
    }

    stopped = false;
    restartTimer = clearTimer(restartTimer);

    let spawned: ChildLike;
    try {
      spawned = spawn(exePath, [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      logStartup("sidecar-spawn-failed", { exePath, error: errorMessage(error) });
      scheduleRestart(0);
      return false;
    }

    child = spawned;
    parseErrors = 0;
    lineReader = readline.createInterface({ input: spawned.stdout, crlfDelay: Infinity });
    lineReader.on("line", handleLine);
    spawned.stdin.on("error", (error) => {
      // EPIPE while the helper is exiting; the exit handler cleans up.
      logStartup("sidecar-stdin-error", { error: errorMessage(error) });
    });
    spawned.stderr?.setEncoding?.("utf8");
    spawned.stderr?.on("data", (chunk) => {
      const message = String(chunk || "").trim();
      if (message) {
        logStartup("sidecar-stderr", message.slice(0, 500));
      }
    });
    spawned.on("error", (error) => {
      logStartup("sidecar-spawn-error", { exePath, error: errorMessage(error) });
      handleExit(spawned, { error: errorMessage(error) });
    });
    spawned.on("exit", (code, signal) => handleExit(spawned, { code, signal }));

    helloTimer = setTimeout(() => {
      helloTimer = undefined;
      if (child === spawned && !ready) {
        logStartup("sidecar-hello-timeout", { timeoutMs: helloTimeoutMs });
        killChild();
      }
    }, helloTimeoutMs);

    return true;
  }

  function stop() {
    stopped = true;
    restartTimer = clearTimer(restartTimer);
    helloTimer = clearTimer(helloTimer);
    settlePending("island-helper stopped");

    const target = child;
    if (!target) {
      return;
    }
    // EOF is the helper's exit signal; kill only if it ignores it.
    try {
      target.stdin.end();
    } catch {
      // Ignore: the kill below still runs.
    }
    const killTimer = setTimeout(() => {
      try {
        target.kill();
      } catch {
        // Already gone.
      }
    }, killTimeoutMs);
    killTimer.unref?.();
    target.on("exit", () => clearTimeout(killTimer));
  }

  function subscribe(topic: SidecarTopic, listener: SidecarListener) {
    let set = listeners.get(topic);
    const firstListener = !set;
    if (!set) {
      set = new Set();
      listeners.set(topic, set);
    }
    set.add(listener);

    if (firstListener) {
      sendSubscription("subscribe", [topic]);
    } else if (ready && lastValues.has(topic)) {
      // The helper only re-sends state on subscribe; a second listener gets the cached value.
      const value = lastValues.get(topic)!;
      try {
        listener.onValue(value);
      } catch (error) {
        logStartup("sidecar-listener-error", { topic, error: errorMessage(error) });
      }
    }
    start();

    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      const current = listeners.get(topic);
      if (!current?.delete(listener) || current.size > 0) {
        return;
      }
      listeners.delete(topic);
      lastValues.delete(topic);
      sendSubscription("unsubscribe", [topic]);
    };
  }

  function request(cmd: string, payload: Record<string, unknown> = {}, timeoutMs = defaultRequestTimeoutMs) {
    return new Promise<SidecarResult>((resolve) => {
      if (!ready) {
        resolve({ ok: false, error: "island-helper is not running", transportError: true });
        return;
      }

      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: `island-helper did not answer ${cmd}`, transportError: true });
      }, timeoutMs);
      pending.set(id, { resolve, timer });

      if (!send({ ...payload, id, cmd })) {
        pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, error: "island-helper is not running", transportError: true });
      }
    });
  }

  return {
    start,
    stop,
    subscribe,
    request,
    get ready() {
      return ready;
    },
    get disabled() {
      return disabled;
    },
    get pid() {
      return child?.pid;
    }
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
