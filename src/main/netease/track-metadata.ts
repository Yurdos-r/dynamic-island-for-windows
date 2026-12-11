import { asRecord, type LooseRecord } from "../util";

// A track read from NetEase's cache files or history database.
export interface NeteaseTrack {
  id: string;
  title: string;
  artist: string;
  albumTitle: string;
  cover: string;
  durationSeconds: number;
  // When it started playing (history entries only).
  startedAtMs?: number;
}

// A track and where it was found, e.g. "netease-playing-list".
export interface NeteaseTrackCandidate {
  source: string;
  track: NeteaseTrack;
}

// The fields of a media snapshot used to find its track in NetEase's cache.
export interface TrackMatchSnapshot {
  ncmId?: unknown;
  genres?: unknown;
  title?: unknown;
  artist?: unknown;
  source?: unknown;
  sourceApp?: unknown;
}

const DEFAULT_DURATION_SECONDS = 228;

function sanitizeCoverUrl(value: unknown) {
  if (typeof value !== "string" || !value.trim()) {
    return "";
  }

  try {
    const url = new URL(value.trim());
    return ["http:", "https:", "data:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function normalizeNeteaseTrack(rawTrack: unknown): NeteaseTrack | undefined {
  const raw = asRecord(rawTrack);
  const value = raw.track ?? rawTrack;
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const track = value as LooseRecord;
  const title = typeof track.name === "string" ? track.name.trim() : "";
  const artists = Array.isArray(track.artists) ? track.artists : [];
  const artist = artists
    .map((item: unknown) => {
      const name = asRecord(item).name;
      return typeof name === "string" ? name.trim() : "";
    })
    .filter(Boolean)
    .join(" / ");
  const durationMilliseconds = Number(track.duration);
  const album = track.album && typeof track.album === "object" ? (track.album as LooseRecord) : undefined;
  const cover = typeof album?.picUrl === "string" && album.picUrl ? album.picUrl : typeof album?.cover === "string" ? album.cover : "";

  if (!title && !artist) {
    return undefined;
  }

  return {
    id: String(track.id ?? raw.id ?? ""),
    title: title || "Unknown Title",
    artist: artist || "NetEase Cloud Music",
    albumTitle: typeof album?.name === "string" ? album.name : "",
    cover: sanitizeCoverUrl(cover),
    durationSeconds: Number.isFinite(durationMilliseconds) && durationMilliseconds > 0
      ? Math.round(durationMilliseconds / 1000)
      : DEFAULT_DURATION_SECONDS
  };
}

function normalizeSearchText(value: unknown) {
  return String(value || "")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[·・,，、/\\|()[\]（）【】《》<>「」『』"'“”‘’._-]/g, "");
}

function splitArtistTokens(value: unknown) {
  return String(value || "")
    .split(/\s*(?:\/|,|，|、|&|和|;|；)\s*/)
    .map(normalizeSearchText)
    .filter(Boolean);
}

function normalizeTrackId(value: unknown) {
  const text = String(value ?? "").trim();
  return /^\d+$/.test(text) && text !== "0" ? text : "";
}

function extractNcmIdFromMediaSnapshot(mediaSnapshot: TrackMatchSnapshot | undefined) {
  const candidates = [
    mediaSnapshot?.ncmId,
    ...(Array.isArray(mediaSnapshot?.genres) ? mediaSnapshot.genres : [])
  ];

  for (const candidate of candidates) {
    const exactId = normalizeTrackId(candidate);
    if (exactId) {
      return exactId;
    }

    const match = String(candidate ?? "").match(/\bNCM-(\d+)\b/i);
    const prefixedId = normalizeTrackId(match?.[1]);
    if (prefixedId) {
      return prefixedId;
    }
  }

  return "";
}

function isTrackMetadataMatch(track: NeteaseTrack | undefined, mediaSnapshot: TrackMatchSnapshot | undefined) {
  const wantedTitle = normalizeSearchText(mediaSnapshot?.title);
  const trackTitle = normalizeSearchText(track?.title);

  if (!wantedTitle || !trackTitle || wantedTitle !== trackTitle) {
    return false;
  }

  const wantedArtists = splitArtistTokens(mediaSnapshot?.artist || mediaSnapshot?.sourceApp);
  const trackArtist = normalizeSearchText(track?.artist);

  if (!wantedArtists.length || !trackArtist) {
    return true;
  }

  return wantedArtists.some((artist) => trackArtist.includes(artist) || artist.includes(trackArtist));
}

function pickNeteasePlaylistTrack(playlist: unknown) {
  const rawList = asRecord(playlist).list;
  const list: unknown[] = Array.isArray(rawList) ? rawList : [];
  if (!list.length) {
    return undefined;
  }

  const playedItems = list.filter((item) => asRecord(item).isPlayedOnce);
  return normalizeNeteaseTrack(playedItems[playedItems.length - 1] ?? list[0]);
}

function isLikelyNeteaseSongObject(item: unknown): item is LooseRecord {
  return (
    isObject(item) &&
    typeof item.id !== "undefined" &&
    typeof item.name === "string" &&
    Number.isFinite(Number(item.duration)) &&
    Array.isArray(item.artists)
  );
}

function isObject(value: unknown): value is LooseRecord {
  return Boolean(value) && typeof value === "object";
}

function normalizeNeteaseHistoryTrack(item: unknown, startedAtMs?: number): NeteaseTrack | undefined {
  if (!isLikelyNeteaseSongObject(item)) {
    return undefined;
  }

  const normalized = normalizeNeteaseTrack(item);
  const playtime = Number(startedAtMs ?? item.playtime);

  if (!normalized || !Number.isFinite(playtime) || playtime <= 0) {
    return undefined;
  }

  return {
    ...normalized,
    startedAtMs: playtime
  };
}

function pickLatestNeteaseHistoryTrack(items: unknown[]) {
  return items
    .map((item) => normalizeNeteaseHistoryTrack(item))
    .filter((track): track is NeteaseTrack => Boolean(track))
    .sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0))[0];
}

function pickMatchingTrack(items: unknown[], mediaSnapshot: TrackMatchSnapshot | undefined) {
  return items.map((item) => normalizeNeteaseHistoryTrack(item) ?? normalizeNeteaseTrack(item)).find((track) => isTrackMetadataMatch(track, mediaSnapshot));
}

function pickTrackById(items: unknown[], wantedId: string) {
  return items.map((item) => normalizeNeteaseHistoryTrack(item) ?? normalizeNeteaseTrack(item)).find((track) => normalizeTrackId(track?.id) === wantedId);
}

function pickNeteaseFmTrack(fmPlay: unknown) {
  const fm = asRecord(fmPlay);
  const queue: unknown[] = Array.isArray(fm.queue) ? fm.queue : [];
  if (!queue.length) {
    return undefined;
  }

  const index = typeof fm.currentIndex === "number" && Number.isInteger(fm.currentIndex) ? fm.currentIndex : 0;
  return normalizeNeteaseTrack(queue[Math.max(0, Math.min(index, queue.length - 1))]);
}

function isNeteaseSnapshot(snapshot: { source?: unknown } | undefined) {
  return typeof snapshot?.source === "string" && snapshot.source.startsWith("netease-");
}

function isCloudMusicMediaSnapshot(snapshot: { source?: unknown; sourceApp?: unknown } | undefined) {
  const marker = [snapshot?.source, snapshot?.sourceApp].filter(Boolean).join(" ").toLowerCase();
  return marker.includes("cloudmusic") || marker.includes("netease");
}

export {
  extractNcmIdFromMediaSnapshot,
  isCloudMusicMediaSnapshot,
  isNeteaseSnapshot,
  pickLatestNeteaseHistoryTrack,
  pickMatchingTrack,
  pickNeteaseFmTrack,
  pickNeteasePlaylistTrack,
  pickTrackById
};
