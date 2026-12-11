import { setAttr, setData, setStyle } from "../dom";
import { renderLyricsListView } from "./lyrics-sync";
import { setText } from "./dom-text";
import type { ViewSyncContext } from "./view-sync-context";

export function syncMediaSurface(context: ViewSyncContext) {
  setText(context, '[data-field="track-title"]', context.track.title);
  setText(context, '[data-field="track-artist"]', context.track.artist);
  setText(context, '[data-field="duration-time"]', context.formatTime(context.track.durationSeconds));
  renderLyricsListView(context);
  // The position only shows in the expanded card. Writing it while collapsed
  // still restarted the bar's width transition on every sync (a layout per
  // frame), so it is brought up to date when the card opens instead.
  if (context.mode === "expanded") {
    syncPlaybackPosition(context);
  }

  const albumArt = context.app.querySelector<HTMLElement>(".shared-album-art");
  if (albumArt) {
    setData(albumArt, "hasCover", context.track.cover ? "true" : "false");
    // data: URLs keep `"` and `\` unescaped, which would end the CSS string early.
    const cover = (context.track.cover || "").replace(/["\\\n\r]/g, (char) => encodeURIComponent(char));
    setStyle(albumArt, "backgroundImage", cover ? `url("${cover}")` : "");
  }

  context.app.querySelectorAll<HTMLButtonElement>(".play-toggle").forEach((button) => {
    setAttr(button, "aria-label", context.playing ? "暂停" : "播放");
  });

  context.app.querySelectorAll<HTMLButtonElement>('[data-action="favorite-track"]').forEach((button) => {
    setAttr(button, "aria-pressed", context.favorited ? "true" : "false");
  });
}

function syncPlaybackPosition(context: ViewSyncContext) {
  setText(context, '[data-field="elapsed-time"]', context.formatTime(context.progressSeconds));

  const progressTrack = context.app.querySelector<HTMLElement>(".progress-track");
  if (progressTrack) {
    setAttr(progressTrack, "aria-valuemax", context.track.durationSeconds.toString());
    setAttr(progressTrack, "aria-valuenow", Math.round(context.progressSeconds).toString());
    setAttr(
      progressTrack,
      "aria-valuetext",
      `${context.formatTime(context.progressSeconds)} / ${context.formatTime(context.track.durationSeconds)}`
    );
  }

  const progressFill = context.app.querySelector<HTMLElement>('[data-field="progress-fill"]');
  if (progressFill) {
    setStyle(progressFill, "width", context.progressPercent());
  }
}
