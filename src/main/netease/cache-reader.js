const fs = require("node:fs");

const {
  pickLatestNeteaseHistoryTrack,
  pickMatchingTrack,
  pickTrackById
} = require("./track-metadata");

function fileExists(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath);
  } catch {
    return false;
  }
}

// NetEase's cache files (playingList can be megabytes of JSON) and its SQLite
// history are read on every media update. Parsed results are cached against the
// files' mtime and size, so they are only read again after NetEase writes them.
const MAX_CACHED_READS = 16;
const cachedReads = new Map();

function getFileStamp(filePath) {
  try {
    const stats = fs.statSync(filePath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return "";
  }
}

function readWithStamp(key, stamp, read) {
  const cached = cachedReads.get(key);
  if (cached && cached.stamp === stamp) {
    return cached.value;
  }

  const value = read();
  cachedReads.delete(key);
  cachedReads.set(key, { stamp, value });
  if (cachedReads.size > MAX_CACHED_READS) {
    cachedReads.delete(cachedReads.keys().next().value);
  }
  return value;
}

function clearCachedReads() {
  cachedReads.clear();
}

function safeReadJson(filePath) {
  const stamp = getFileStamp(filePath);
  if (!stamp) {
    return undefined;
  }

  return readWithStamp(`json:${filePath}`, stamp, () => {
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return undefined;
    }
  });
}

// SQLite may keep recent writes in the -wal file until a checkpoint, so both
// files make up the database's stamp.
function getDatabaseStamp(databasePath) {
  const stamp = getFileStamp(databasePath);
  return stamp ? `${stamp}|${getFileStamp(`${databasePath}-wal`)}` : "";
}

function getFileModifiedTime(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function parseNeteaseExecutableFromCommand(command) {
  const text = String(command || "").trim();
  const quotedMatch = text.match(/^"([^"]*cloudmusic\.exe)"/i);
  const plainMatch = quotedMatch ? undefined : text.match(/^(.+?cloudmusic\.exe)\b/i);

  return quotedMatch?.[1] || plainMatch?.[1]?.trim();
}

function parseRegistryCommandValue(output) {
  const line = String(output || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => /\bREG_(?:SZ|EXPAND_SZ)\b/i.test(item));

  if (!line) {
    return "";
  }

  return line.replace(/^.*?\bREG_(?:SZ|EXPAND_SZ)\b\s+/i, "").trim();
}

function extractJsonObjects(text, marker) {
  const objects = [];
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

function parseHistoryRows(rows) {
  return rows
    .map((row) => {
      try {
        const item = JSON.parse(row.jsonStr);
        item.playtime = Number(row.playtime ?? item.playtime);
        return item;
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
}

function createNeteaseHistoryReader(options = {}) {
  const sqliteDatabaseSync = options.sqliteDatabaseSync;
  const logStartup = typeof options.logStartup === "function" ? options.logStartup : () => {};
  let sqliteWarningLogged = false;

  function logSqliteError(error) {
    if (!sqliteWarningLogged) {
      sqliteWarningLogged = true;
      logStartup("netease-sqlite-error", error?.message || String(error));
    }
  }

  function queryHistoryItems(webDbPath, limit) {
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

  function queryHistoryRows(webDbPath, limit) {
    let database;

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
  function readHistoryTextItems(webDbPath) {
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

  function pickHistoryTrackFromSqlite(webDbPath) {
    const items = queryHistoryItems(webDbPath, 20);
    return items ? pickLatestNeteaseHistoryTrack(items) : undefined;
  }

  function pickHistoryTrackFromText(webDbPath) {
    const items = readHistoryTextItems(webDbPath);
    return items.length ? pickLatestNeteaseHistoryTrack(items) : undefined;
  }

  function pickHistoryTrack(webDbPath) {
    return pickHistoryTrackFromSqlite(webDbPath) ?? pickHistoryTrackFromText(webDbPath);
  }

  function pickMatchingHistoryTrackFromSqlite(webDbPath, mediaSnapshot) {
    const items = queryHistoryItems(webDbPath, 80);
    return items ? pickMatchingTrack(items, mediaSnapshot) : undefined;
  }

  function pickMatchingHistoryTrackFromText(webDbPath, mediaSnapshot) {
    const items = readHistoryTextItems(webDbPath);
    return items.length ? pickMatchingTrack(items, mediaSnapshot) : undefined;
  }

  function pickMatchingHistoryTrack(webDbPath, mediaSnapshot) {
    return pickMatchingHistoryTrackFromSqlite(webDbPath, mediaSnapshot) ?? pickMatchingHistoryTrackFromText(webDbPath, mediaSnapshot);
  }

  function pickHistoryTrackByIdFromSqlite(webDbPath, wantedId) {
    const items = queryHistoryItems(webDbPath, 120);
    return items ? pickTrackById(items, wantedId) : undefined;
  }

  function pickHistoryTrackByIdFromText(webDbPath, wantedId) {
    const items = readHistoryTextItems(webDbPath);
    return items.length ? pickTrackById(items, wantedId) : undefined;
  }

  function pickHistoryTrackById(webDbPath, wantedId) {
    return pickHistoryTrackByIdFromSqlite(webDbPath, wantedId) ?? pickHistoryTrackByIdFromText(webDbPath, wantedId);
  }

  return {
    pickHistoryTrack,
    pickHistoryTrackById,
    pickMatchingHistoryTrack
  };
}

module.exports = {
  clearCachedReads,
  createNeteaseHistoryReader,
  fileExists,
  getFileModifiedTime,
  parseNeteaseExecutableFromCommand,
  parseRegistryCommandValue,
  safeReadJson
};
