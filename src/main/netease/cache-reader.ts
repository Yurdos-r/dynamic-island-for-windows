import fs from "node:fs";

import {
  pickLatestNeteaseHistoryTrack,
  pickMatchingTrack,
  pickTrackById
} from "./track-metadata";
import type { LogStartup } from "../logger";
import type { TrackMatchSnapshot } from "./track-metadata";
import { asRecord, errorMessage } from "../util";

// The part of node:sqlite's DatabaseSync used here; tests pass a fake.
export interface SqliteDatabase {
  prepare(sql: string): { all(): unknown[] };
  close(): void;
}
export type SqliteDatabaseConstructor = new (path: string, options: { readOnly: boolean }) => SqliteDatabase;

function fileExists(filePath: string | undefined): filePath is string {
  try {
    return Boolean(filePath) && fs.existsSync(filePath as string);
  } catch {
    return false;
  }
}

// NetEase's cache files (playingList can be megabytes of JSON) and its SQLite
// history are read on every media update. Parsed results are cached against the
// files' mtime and size, so they are only read again after NetEase writes them.
const MAX_CACHED_READS = 16;
const cachedReads = new Map<string, { stamp: string; value: unknown }>();

function getFileStamp(filePath: string) {
  try {
    const stats = fs.statSync(filePath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return "";
  }
}

function readWithStamp<T>(key: string, stamp: string, read: () => T): T {
  const cached = cachedReads.get(key);
  if (cached && cached.stamp === stamp) {
    return cached.value as T;
  }

  const value = read();
  cachedReads.delete(key);
  cachedReads.set(key, { stamp, value });
  if (cachedReads.size > MAX_CACHED_READS) {
    const oldest = cachedReads.keys().next().value;
    if (oldest !== undefined) {
      cachedReads.delete(oldest);
    }
  }
  return value;
}

function clearCachedReads() {
  cachedReads.clear();
}

function safeReadJson(filePath: string): unknown {
  const stamp = getFileStamp(filePath);
  if (!stamp) {
    return undefined;
  }

  return readWithStamp<unknown>(`json:${filePath}`, stamp, () => {
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return undefined;
    }
  });
}

// SQLite may keep recent writes in the -wal file until a checkpoint, so both
// files make up the database's stamp.
function getDatabaseStamp(databasePath: string) {
  const stamp = getFileStamp(databasePath);
  return stamp ? `${stamp}|${getFileStamp(`${databasePath}-wal`)}` : "";
}

function getFileModifiedTime(filePath: string) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function parseNeteaseExecutableFromCommand(command: unknown) {
  const text = String(command || "").trim();
  const quotedMatch = text.match(/^"([^"]*cloudmusic\.exe)"/i);
  const plainMatch = quotedMatch ? undefined : text.match(/^(.+?cloudmusic\.exe)\b/i);

  return quotedMatch?.[1] || plainMatch?.[1]?.trim();
}

function parseRegistryCommandValue(output: unknown) {
  const line = String(output || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => /\bREG_(?:SZ|EXPAND_SZ)\b/i.test(item));

  if (!line) {
    return "";
  }

  return line.replace(/^.*?\bREG_(?:SZ|EXPAND_SZ)\b\s+/i, "").trim();
}

function extractJsonObjects(text: string, marker: string) {
  const objects: unknown[] = [];
  let searchIndex = 0;

  while (searchIndex < text.length) {
    const start = text.indexOf(marker, searchIndex);
    if (start === -1) {
      break;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < text.length; index += 1) {
      const character = text[index];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (character === "\\") {
          escaped = true;
        } else if (character === "\"") {
          inString = false;
        }
        continue;
      }

      if (character === "\"") {
        inString = true;
        continue;
      }

      if (character === "{") {
        depth += 1;
      } else if (character === "}") {
        depth -= 1;

        if (depth === 0) {
          const rawJson = text.slice(start, index + 1);
          try {
            objects.push(JSON.parse(rawJson));
          } catch {
            // SQLite pages can contain partial stale records.
          }
          searchIndex = index + 1;
          break;
        }
      }
    }

    if (searchIndex <= start) {
      searchIndex = start + marker.length;
    }
  }

  return objects;
}

function parseHistoryRows(rows: unknown[]) {
  return rows
    .map((value) => {
      const row = asRecord(value);
      try {
        const item = asRecord(JSON.parse(String(row.jsonStr)));
        item.playtime = Number(row.playtime ?? item.playtime);
        return item;
      } catch {
        return undefined;
      }
    })
    .filter((item): item is Record<string, unknown> => Boolean(item));
}

function createNeteaseHistoryReader(options: { sqliteDatabaseSync?: SqliteDatabaseConstructor; logStartup?: LogStartup } = {}) {
  const sqliteDatabaseSync = options.sqliteDatabaseSync;
  const logStartup = options.logStartup ?? (() => {});
  let sqliteWarningLogged = false;

  function logSqliteError(error: unknown) {
    if (!sqliteWarningLogged) {
      sqliteWarningLogged = true;
      logStartup("netease-sqlite-error", errorMessage(error));
    }
  }

  function queryHistoryItems(webDbPath: string, limit: number): unknown[] | undefined {
    if (!sqliteDatabaseSync) {
      return undefined;
    }

    const stamp = getDatabaseStamp(webDbPath);
    if (!stamp) {
      return undefined;
    }

    return readWithStamp(`sqlite:${limit}:${webDbPath}`, stamp, () => {
      const rows = queryHistoryRows(webDbPath, limit);
      return rows ? parseHistoryRows(rows) : undefined;
    });
  }

  function queryHistoryRows(webDbPath: string, limit: number) {
    let database: SqliteDatabase | undefined;
    if (!sqliteDatabaseSync) {
      return undefined;
    }

    try {
      database = new sqliteDatabaseSync(webDbPath, { readOnly: true });
      return database
        .prepare(`select playtime, jsonStr from historyTracks where jsonStr is not null order by playtime desc limit ${limit}`)
        .all();
    } catch (error) {
      logSqliteError(error);
      return undefined;
    } finally {
      try {
        database?.close();
      } catch {
        // Best effort cleanup.
      }
    }
  }

  // Fallback when SQLite cannot open the database: scan the raw file for the
  // track JSON objects.
  function readHistoryTextItems(webDbPath: string): unknown[] {
    const stamp = getDatabaseStamp(webDbPath);
    if (!stamp) {
      return [];
    }

    return readWithStamp(`text:${webDbPath}`, stamp, () => {
      try {
        return extractJsonObjects(fs.readFileSync(webDbPath).toString("utf8"), "{\"id\":\"");
      } catch {
        return [];
      }
    });
  }

  function pickHistoryTrackFromSqlite(webDbPath: string) {
    const items = queryHistoryItems(webDbPath, 20);
    return items ? pickLatestNeteaseHistoryTrack(items) : undefined;
  }

  function pickHistoryTrackFromText(webDbPath: string) {
    const items = readHistoryTextItems(webDbPath);
    return items.length ? pickLatestNeteaseHistoryTrack(items) : undefined;
  }

  function pickHistoryTrack(webDbPath: string) {
    return pickHistoryTrackFromSqlite(webDbPath) ?? pickHistoryTrackFromText(webDbPath);
  }

  function pickMatchingHistoryTrackFromSqlite(webDbPath: string, mediaSnapshot: TrackMatchSnapshot | undefined) {
    const items = queryHistoryItems(webDbPath, 80);
    return items ? pickMatchingTrack(items, mediaSnapshot) : undefined;
  }

  function pickMatchingHistoryTrackFromText(webDbPath: string, mediaSnapshot: TrackMatchSnapshot | undefined) {
    const items = readHistoryTextItems(webDbPath);
    return items.length ? pickMatchingTrack(items, mediaSnapshot) : undefined;
  }

  function pickMatchingHistoryTrack(webDbPath: string, mediaSnapshot: TrackMatchSnapshot | undefined) {
    return pickMatchingHistoryTrackFromSqlite(webDbPath, mediaSnapshot) ?? pickMatchingHistoryTrackFromText(webDbPath, mediaSnapshot);
  }

  function pickHistoryTrackByIdFromSqlite(webDbPath: string, wantedId: string) {
    const items = queryHistoryItems(webDbPath, 120);
    return items ? pickTrackById(items, wantedId) : undefined;
  }

  function pickHistoryTrackByIdFromText(webDbPath: string, wantedId: string) {
    const items = readHistoryTextItems(webDbPath);
    return items.length ? pickTrackById(items, wantedId) : undefined;
  }

  function pickHistoryTrackById(webDbPath: string, wantedId: string) {
    return pickHistoryTrackByIdFromSqlite(webDbPath, wantedId) ?? pickHistoryTrackByIdFromText(webDbPath, wantedId);
  }

  return {
    pickHistoryTrack,
    pickHistoryTrackById,
    pickMatchingHistoryTrack
  };
}

export type NeteaseHistoryReader = ReturnType<typeof createNeteaseHistoryReader>;

export {
  clearCachedReads,
  createNeteaseHistoryReader,
  fileExists,
  getFileModifiedTime,
  parseNeteaseExecutableFromCommand,
  parseRegistryCommandValue,
  safeReadJson
};
