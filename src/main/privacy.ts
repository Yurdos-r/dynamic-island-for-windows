import type { PrivacyKind, PrivacySnapshot } from "../shared/contracts";
import type { LogStartup } from "./logger";
import { asRecord, type ValueSource } from "./util";

const PRIVACY_KIND_PRIORITY: readonly PrivacyKind[] = ["camera", "microphone", "location"];
const PRIVACY_KINDS: ReadonlySet<string> = new Set(PRIVACY_KIND_PRIORITY);

function isPrivacyKind(value: unknown): value is PrivacyKind {
  return typeof value === "string" && PRIVACY_KINDS.has(value);
}

function normalizeStringArray(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }

  return typeof value === "string" ? [value] : [];
}

function normalizePrivacySnapshot(input: unknown = {}): PrivacySnapshot {
  const rawSnapshot = asRecord(input);
  const items: unknown[] = Array.isArray(rawSnapshot.items) ? rawSnapshot.items : [];
  const sanitizedItems = items
    .map((value) => {
      const item = asRecord(value);
      return {
        kind: isPrivacyKind(item.kind) ? item.kind : undefined,
        app: typeof item.app === "string" ? item.app.trim() : "",
        startedAt: typeof item.startedAt === "number" && Number.isFinite(item.startedAt) ? item.startedAt : 0
      };
    })
    .filter((item): item is { kind: PrivacyKind; app: string; startedAt: number } => Boolean(item.kind));
  const withDisplayNames = sanitizedItems.map((item) => ({
    ...item,
    displayName: item.app.replace(/#/g, "\\").split("\\").filter(Boolean).pop() || item.app
  }));

  const rawKinds = normalizeStringArray(rawSnapshot.activeKinds)
    .concat(withDisplayNames.map((item) => item.kind));
  const activeKinds = PRIVACY_KIND_PRIORITY.filter((kind) => rawKinds.includes(kind));
  const kind = PRIVACY_KIND_PRIORITY.find((candidate) => activeKinds.includes(candidate)) || "none";
  const activeApps = withDisplayNames;
  const active = activeKinds.length > 0;

  return {
    available: rawSnapshot.available !== false,
    active,
    kind,
    activeKinds,
    apps: activeApps,
    updatedAt: Date.now()
  };
}

// Fed by island-helper's privacy topic ({ start(onValue, onDown), stop() }),
// which reports microphone (WASAPI capture sessions), camera (sensor activity)
// and location (ConsentStore registry) use as it happens.
interface PrivacyMonitorOptions {
  logStartup?: LogStartup;
  emitSnapshot?: (snapshot: PrivacySnapshot) => void;
  source?: ValueSource;
}

function createPrivacyMonitor(options: PrivacyMonitorOptions = {}) {
  const logStartup = options.logStartup ?? (() => {});
  const emitSnapshot = options.emitSnapshot ?? (() => {});
  const source = options.source;
  let started = false;
  let lastPayload = "";

  function sendPrivacySnapshot(snapshot: PrivacySnapshot) {
    const payload = JSON.stringify({ ...snapshot, updatedAt: 0 });
    if (payload === lastPayload) {
      return;
    }

    lastPayload = payload;
    logStartup("privacy-update", {
      active: snapshot.active,
      kind: snapshot.kind,
      activeKinds: snapshot.activeKinds
    });
    emitSnapshot(snapshot);
  }

  function start() {
    if (started) {
      return;
    }

    started = true;
    if (!source) {
      logStartup("privacy-unavailable", { reason: "no-native-helper" });
      sendPrivacySnapshot(normalizePrivacySnapshot({ available: false }));
      return;
    }

    source.start(
      (rawSnapshot) => sendPrivacySnapshot(normalizePrivacySnapshot(rawSnapshot)),
      // Helper gone: clear the indicators rather than leave them stuck on.
      () => sendPrivacySnapshot(normalizePrivacySnapshot({ available: false }))
    );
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
  createPrivacyMonitor,
  normalizePrivacySnapshot
};
