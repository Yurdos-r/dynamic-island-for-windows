import path from "node:path";
import { getFileModifiedTime, safeReadJson } from "./cache-reader";
import {
  extractNcmIdFromMediaSnapshot,
  pickMatchingTrack,
  pickNeteaseFmTrack,
  pickNeteasePlaylistTrack,
  pickTrackById
} from "./track-metadata";
import type { NeteaseHistoryReader } from "./cache-reader";
import type { NeteaseTrack, NeteaseTrackCandidate, TrackMatchSnapshot } from "./track-metadata";
import { asRecord } from "../util";

const NETEASE_STATIC_CACHE_MAX_AGE = 1000 * 60 * 5;
const NETEASE_HISTORY_GRACE_MS = 1000 * 60 * 10;

function getPlaylistTracks(playlist: unknown): unknown[] {
  const list = asRecord(playlist).list;
  return (Array.isArray(list) ? list : [])
    .map((item: unknown) => asRecord(item).track ?? item)
    .filter(Boolean);
}

function getFmQueue(fmPlay: unknown): unknown[] {
  const queue = asRecord(fmPlay).queue;
  return Array.isArray(queue) ? queue : [];
}

function pickMatchingPlaylistTrack(playlist: unknown, mediaSnapshot: TrackMatchSnapshot | undefined) {
  return pickMatchingTrack(getPlaylistTracks(playlist), mediaSnapshot);
}

function pickPlaylistTrackById(playlist: unknown, wantedId: string) {
  return pickTrackById(getPlaylistTracks(playlist), wantedId);
}

function pickMatchingFmTrack(fmPlay: unknown, mediaSnapshot: TrackMatchSnapshot | undefined) {
  return pickMatchingTrack(getFmQueue(fmPlay), mediaSnapshot);
}

function pickFmTrackById(fmPlay: unknown, wantedId: string) {
  return pickTrackById(getFmQueue(fmPlay), wantedId);
}

interface CandidateEntry {
  source: string;
  track: NeteaseTrack | undefined;
}

function hasTrack<T extends CandidateEntry>(candidate: T): candidate is T & NeteaseTrackCandidate {
  return Boolean(candidate.track);
}

function createNeteaseTrackSelector(options: { env?: NodeJS.ProcessEnv; historyReader: NeteaseHistoryReader }) {
  const env = options.env || process.env;
  const historyReader = options.historyReader;

  function getCachePaths() {
    const root = path.join(env.LOCALAPPDATA || "", "NetEase", "CloudMusic");

    return {
      playingListPath: path.join(root, "webdata", "file", "playingList"),
      fmPlayPath: path.join(root, "webdata", "file", "fmPlay"),
      webDbPath: path.join(root, "Library", "webdb.dat")
    };
  }

  function pickSnapshotCandidate() {
    const { playingListPath, fmPlayPath, webDbPath } = getCachePaths();
    const historyTrack = historyReader.pickHistoryTrack(webDbPath);
    const candidates = [
      {
        modifiedAt: Number(historyTrack?.startedAtMs) || getFileModifiedTime(webDbPath),
        maxAge: Math.max((historyTrack?.durationSeconds || 0) * 1000 + NETEASE_HISTORY_GRACE_MS, NETEASE_STATIC_CACHE_MAX_AGE),
        source: "netease-history",
        track: historyTrack
      },
      {
        modifiedAt: getFileModifiedTime(playingListPath),
        maxAge: NETEASE_STATIC_CACHE_MAX_AGE,
        source: "netease-playing-list",
        track: pickNeteasePlaylistTrack(safeReadJson(playingListPath))
      },
      {
        modifiedAt: getFileModifiedTime(fmPlayPath),
        maxAge: NETEASE_STATIC_CACHE_MAX_AGE,
        source: "netease-fm",
        track: pickNeteaseFmTrack(safeReadJson(fmPlayPath))
      }
    ]
      .filter(hasTrack)
      .filter((candidate) => candidate.modifiedAt > 0 && Date.now() - candidate.modifiedAt <= candidate.maxAge)
      .sort((a, b) => b.modifiedAt - a.modifiedAt);

    return candidates[0];
  }

  function pickIdEnrichmentCandidate(mediaSnapshot: TrackMatchSnapshot | undefined) {
    const { playingListPath, fmPlayPath, webDbPath } = getCachePaths();
    const ncmId = extractNcmIdFromMediaSnapshot(mediaSnapshot);
    if (!ncmId) {
      return undefined;
    }

    const idCandidates = [
      {
        source: "netease-inflink-playing-list-id-match",
        track: pickPlaylistTrackById(safeReadJson(playingListPath), ncmId)
      },
      {
        source: "netease-inflink-fm-id-match",
        track: pickFmTrackById(safeReadJson(fmPlayPath), ncmId)
      },
      {
        source: "netease-inflink-history-id-match",
        track: historyReader.pickHistoryTrackById(webDbPath, ncmId)
      }
    ];
    const match = idCandidates.find(hasTrack);

    return match ? { ...match, ncmId } : undefined;
  }

  function pickTextEnrichmentCandidate(mediaSnapshot: TrackMatchSnapshot | undefined) {
    const { playingListPath, fmPlayPath, webDbPath } = getCachePaths();
    const candidates = [
      {
        source: "netease-playing-list-match",
        track: pickMatchingPlaylistTrack(safeReadJson(playingListPath), mediaSnapshot)
      },
      {
        source: "netease-fm-match",
        track: pickMatchingFmTrack(safeReadJson(fmPlayPath), mediaSnapshot)
      },
      {
        source: "netease-history-match",
        track: historyReader.pickMatchingHistoryTrack(webDbPath, mediaSnapshot)
      }
    ];

    return candidates.find(hasTrack);
  }

  return {
    getCachePaths,
    pickIdEnrichmentCandidate,
    pickSnapshotCandidate,
    pickTextEnrichmentCandidate
  };
}

export {
  createNeteaseTrackSelector
};
