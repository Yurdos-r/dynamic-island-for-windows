import {
  chooseMediaSnapshot,
  isPlaceholderArtist,
  normalizeMediaSnapshot
} from "./media-normalizer";
import type { NormalizedMediaSnapshot, RawMediaSnapshot } from "./media-normalizer";
import type { MediaRuntime } from "./media-runtime";

type SourceSnapshot = RawMediaSnapshot & { available?: boolean; active?: boolean };

// What NetEase's cache adds to a system media snapshot it matched.
export interface NeteaseMediaInfo {
  source: string;
  sourceApp?: string;
  title?: string;
  artist?: string;
  cover?: string;
  albumTitle?: string;
  durationSeconds?: number;
  positionSeconds?: number;
}

export interface MediaSourceQueryOptions {
  platform?: string;
  nativeMediaSession: { getSnapshot(): RawMediaSnapshot | Promise<RawMediaSnapshot> };
  inflinkBridge: { getSnapshot(): SourceSnapshot | undefined };
  neteaseProvider: {
    enrichMediaSnapshot(snapshot: NormalizedMediaSnapshot): Promise<NeteaseMediaInfo | undefined>;
    getSnapshot(): Promise<SourceSnapshot>;
  };
  runtime: MediaRuntime;
}

function createMediaSourceQuery(options: MediaSourceQueryOptions) {
  const platform = options.platform || process.platform;
  const nativeMediaSession = options.nativeMediaSession;
  const inflinkBridge = options.inflinkBridge;
  const neteaseProvider = options.neteaseProvider;
  const runtime = options.runtime;

  if (!nativeMediaSession || !inflinkBridge || !neteaseProvider || !runtime) {
    throw new Error("native media, inflink bridge, netease provider, and runtime are required to create media source query.");
  }

  async function maybeEnrichWithNetease(mediaSnapshot: NormalizedMediaSnapshot): Promise<NormalizedMediaSnapshot> {
    if (!mediaSnapshot.active || platform !== "win32") {
      return mediaSnapshot;
    }

    const neteaseSnapshot = await neteaseProvider.enrichMediaSnapshot(mediaSnapshot);
    if (!neteaseSnapshot) {
      return mediaSnapshot;
    }

    return {
      ...mediaSnapshot,
      source: neteaseSnapshot.source,
      sourceApp: mediaSnapshot.sourceApp || neteaseSnapshot.sourceApp || "",
      playing: mediaSnapshot.playing,
      status: mediaSnapshot.status,
      title: mediaSnapshot.title === "Unknown Title" ? neteaseSnapshot.title || mediaSnapshot.title : mediaSnapshot.title,
      artist: isPlaceholderArtist(mediaSnapshot.artist, mediaSnapshot.sourceApp)
        ? neteaseSnapshot.artist || mediaSnapshot.artist
        : mediaSnapshot.artist,
      cover: neteaseSnapshot.cover || mediaSnapshot.cover,
      albumTitle: neteaseSnapshot.albumTitle || mediaSnapshot.albumTitle,
      durationSeconds: neteaseSnapshot.durationSeconds || mediaSnapshot.durationSeconds,
      positionSeconds: Number.isFinite(mediaSnapshot.positionSeconds)
        ? mediaSnapshot.positionSeconds
        : neteaseSnapshot.positionSeconds ?? 0
    };
  }

  async function queryWindowsMediaSnapshot(): Promise<RawMediaSnapshot> {
    if (platform !== "win32") {
      return { available: false, active: false };
    }

    return nativeMediaSession.getSnapshot();
  }

  async function queryMediaSnapshot() {
    const rawSnapshot = await queryWindowsMediaSnapshot();
    const mediaSnapshot = normalizeMediaSnapshot(rawSnapshot);
    const inflinkSnapshot: SourceSnapshot | undefined = platform === "win32" ? inflinkBridge.getSnapshot() : { available: false, active: false };
    const trustedInflinkSnapshot: SourceSnapshot = inflinkSnapshot?.active
      ? inflinkSnapshot
      : { available: false, active: false };

    if (trustedInflinkSnapshot.active) {
      return normalizeMediaSnapshot(trustedInflinkSnapshot);
    }

    const enrichedMediaSnapshot = await maybeEnrichWithNetease(mediaSnapshot);
    const neteaseSnapshot = platform === "win32" ? await neteaseProvider.getSnapshot() : { available: false, active: false };

    return chooseMediaSnapshot(enrichedMediaSnapshot, neteaseSnapshot, trustedInflinkSnapshot);
  }

  return {
    maybeEnrichWithNetease,
    queryMediaSnapshot,
    queryWindowsMediaSnapshot
  };
}

export {
  createMediaSourceQuery
};
