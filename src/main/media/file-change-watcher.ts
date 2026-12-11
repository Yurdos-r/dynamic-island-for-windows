import fs from "node:fs";
import type { LogStartup } from "../logger";

export interface WatchTarget {
  dir: string;
  names?: string[];
}

type WatchListener = (eventType: string, fileName: string | Buffer | null) => void;
// The part of fs.watch / FSWatcher used here; tests pass a fake.
type Watch = (dir: string, options: { persistent: boolean }, listener: WatchListener) => {
  close(): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
};

interface FileChangeWatcherOptions {
  targets?: WatchTarget[];
  onChange?: () => void;
  logStartup?: LogStartup;
  label?: string;
  delayMs?: number;
  watch?: Watch;
}

const DEFAULT_DELAY_MS = 300;

// Watches a few directories (ReadDirectoryChangesW under fs.watch) and calls
// onChange once, `delayMs` after the first matching change, so a burst of
// writes to the same files costs one media update. Used for NetEase's cache
// files and the BetterNCM bridge's snapshot.json, instead of re-reading them on
// a timer.
//
// targets: [{ dir, names: ["playingList", ...] }]; names are matched
// case-insensitively. A change event without a file name always matches.
function createFileChangeWatcher(options: FileChangeWatcherOptions = {}) {
  const targets = Array.isArray(options.targets) ? options.targets : [];
  const onChange = options.onChange ?? (() => {});
  const logStartup = options.logStartup ?? (() => {});
  const label = options.label || "file-watch";
  const delayMs = Number.isFinite(options.delayMs) ? Number(options.delayMs) : DEFAULT_DELAY_MS;
  const watch: Watch = options.watch || ((dir, watchOptions, listener) => fs.watch(dir, watchOptions, listener));
  let watchers: ReturnType<Watch>[] = [];
  let timer: NodeJS.Timeout | undefined;

  function trigger() {
    if (timer) {
      return;
    }

    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, delayMs);
  }

  function closeWatcher(watcher: ReturnType<Watch>) {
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
        watcher.on?.("error", (error: Error) => {
          logStartup(`${label}-error`, { dir: target.dir, error: error?.message || String(error) });
          closeWatcher(watcher);
          watchers = watchers.filter((candidate) => candidate !== watcher);
        });
        watchers.push(watcher);
      } catch (caught) {
        const error = caught as NodeJS.ErrnoException;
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

export {
  createFileChangeWatcher
};
