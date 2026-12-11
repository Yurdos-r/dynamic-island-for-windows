const fs = require("node:fs");

const DEFAULT_DELAY_MS = 300;

// Watches a few directories (ReadDirectoryChangesW under fs.watch) and calls
// onChange once, `delayMs` after the first matching change, so a burst of
// writes to the same files costs one media update. Used for NetEase's cache
// files and the BetterNCM bridge's snapshot.json, instead of re-reading them on
// a timer.
//
// targets: [{ dir, names: ["playingList", ...] }]; names are matched
// case-insensitively. A change event without a file name always matches.
function createFileChangeWatcher(options = {}) {
  const targets = Array.isArray(options.targets) ? options.targets : [];
  const onChange = typeof options.onChange === "function" ? options.onChange : () => {};
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  const label = options.label || "file-watch";
  const delayMs = Number.isFinite(options.delayMs) ? options.delayMs : DEFAULT_DELAY_MS;
  const watch = options.watch || fs.watch;
  let watchers = [];
  let timer;

  function trigger() {
    if (timer) {
      return;
    }

    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, delayMs);
  }

  function closeWatcher(watcher) {
    try {
      watcher.close();
    } catch {
      // Already closed.
    }
  }

  function start() {
    if (watchers.length > 0) {
      return true;
    }

    for (const target of targets) {
      if (!target?.dir) {
        continue;
      }

      const names = new Set((target.names || []).map((name) => String(name).toLowerCase()));
      try {
        const watcher = watch(target.dir, { persistent: false }, (_eventType, fileName) => {
          if (!fileName || names.size === 0 || names.has(String(fileName).toLowerCase())) {
            trigger();
          }
        });
        watcher.on?.("error", (error) => {
          logStartup(`${label}-error`, { dir: target.dir, error: error?.message || String(error) });
          closeWatcher(watcher);
          watchers = watchers.filter((candidate) => candidate !== watcher);
        });
        watchers.push(watcher);
      } catch (caught) {
        const error = /** @type {NodeJS.ErrnoException} */ (caught);
        logStartup(`${label}-unavailable`, { dir: target.dir, error: error?.code || error?.message || String(error) });
      }
    }

    return watchers.length > 0;
  }

  function stop() {
    watchers.forEach(closeWatcher);
    watchers = [];
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  return {
    start,
    stop,
    get active() {
      return watchers.length > 0;
    }
  };
}

module.exports = {
  createFileChangeWatcher
};
