const PRIVACY_KIND_PRIORITY = ["camera", "microphone", "location"];
const PRIVACY_KINDS = new Set(PRIVACY_KIND_PRIORITY);

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value;
  }

  return typeof value === "string" ? [value] : [];
}

function normalizePrivacySnapshot(rawSnapshot = {}) {
  const items = Array.isArray(rawSnapshot.items) ? rawSnapshot.items : [];
  const sanitizedItems = items
    .map((item) => ({
      kind: PRIVACY_KINDS.has(item?.kind) ? item.kind : "",
      app: typeof item?.app === "string" ? item.app.trim() : "",
      startedAt: Number.isFinite(item?.startedAt) ? item.startedAt : 0
    }))
    .filter((item) => item.kind);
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
function createPrivacyMonitor(options = {}) {
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const emitSnapshot = typeof options.emitSnapshot === "function" ? options.emitSnapshot : () => {};
  const source = options.source;
  let started = false;
  let lastPayload = "";

  function sendPrivacySnapshot(snapshot) {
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

module.exports = {
  createPrivacyMonitor,
  normalizePrivacySnapshot
};
