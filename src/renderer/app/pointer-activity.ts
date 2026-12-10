// Tells the main process the pointer is over this window's hit region, so its
// hover loop switches from the slow idle rate to the fast rate right away.
const MIN_REPORT_INTERVAL_MS = 150;
let lastReportedAt = Number.NEGATIVE_INFINITY;

export function reportPointerActivity() {
  const now = window.performance.now();
  if (now - lastReportedAt < MIN_REPORT_INTERVAL_MS) {
    return;
  }

  lastReportedAt = now;
  window.island?.notifyPointerActivity?.();
}

export function watchPointerActivity(target: EventTarget = window) {
  target.addEventListener("pointerover", reportPointerActivity, { passive: true });
  target.addEventListener("pointermove", reportPointerActivity, { passive: true });
}
