// Modes in which the main hover loop does nothing but keep the hit state fresh:
// they are dismissed by their own timers or by clicks, not by pointer exit.
const PASSIVE_MAIN_MODES = new Set(["privacy", "privacy-expanded", "clipboard-prompt", "keyboard-lock"]);

// Runs `tick` on a timer whose rate follows `isEngaged()`: the fast hover rate
// while the pointer is near the island or a mode still needs to close, and a slow
// rate otherwise. The slow rate keeps covered-window raising and missed pointer
// events working at ~2 wakeups/s instead of ~31. wake() runs a tick right away
// (pointer activity reported by the renderer, or a mode change).
function createAdaptiveLoop(hoverDetection, tick, isEngaged) {
  const fastInterval = hoverDetection.pollInterval;
  const idleInterval = Number.isFinite(hoverDetection.idlePollInterval) ? hoverDetection.idlePollInterval : fastInterval;
  let running = false;
  let timer;

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }

  function run() {
    timer = undefined;
    if (!running) {
      return;
    }

    tick();

    if (running) {
      schedule(isEngaged() ? fastInterval : idleInterval);
    }
  }

  return {
    start() {
      if (running) {
        return false;
      }
      running = true;
      schedule(fastInterval);
      return true;
    },
    stop() {
      running = false;
      clearTimeout(timer);
      timer = undefined;
    },
    wake() {
      if (running) {
        schedule(0);
      }
    }
  };
}

function isPointerNear(options, hoverDetection) {
  const nearPadding = Number.isFinite(hoverDetection.nearPadding) ? hoverDetection.nearPadding : hoverDetection.exitPadding;
  return Boolean(options.isPointerInsideCard?.(nearPadding));
}

function createMainHoverController(options = {}) {
  const hoverDetection = options.hoverDetection;
  let openTimer;
  let closeTimer;

  function clearOpenTimer() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
  }

  function clearCloseTimer() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function clearTimers() {
    clearOpenTimer();
    clearCloseTimer();
  }

  function getCollapseMode() {
    return options.isPrivacyActive?.() ? "privacy" : "idle";
  }

  function isEngaged() {
    const currentMode = options.getCurrentMode?.() || "idle";
    const settled = PASSIVE_MAIN_MODES.has(currentMode) || currentMode === getCollapseMode();
    return Boolean(openTimer || closeTimer) || !settled || isPointerNear(options, hoverDetection);
  }

  function tick() {
    options.updateMousePassthrough?.();
    const currentMode = options.getCurrentMode?.() || "idle";

    if (PASSIVE_MAIN_MODES.has(currentMode)) {
      clearTimers();
      return;
    }

    const insideCard = Boolean(options.isPointerInsideCard?.(hoverDetection.enterPadding));
    const insideExitArea = Boolean(options.isPointerInsideCard?.(hoverDetection.exitPadding));

    if (insideExitArea) {
      clearCloseTimer();
    }

    if (!options.isPrivacyActive?.() && insideCard && currentMode === "idle" && !openTimer) {
      openTimer = setTimeout(() => {
        openTimer = undefined;

        if (
          !options.isPrivacyActive?.() &&
          options.getCurrentMode?.() === "idle" &&
          options.isPointerInsideCard?.(hoverDetection.enterPadding)
        ) {
          options.requestIslandMode?.("peek");
        }
      }, hoverDetection.openDelay);
    }

    if (insideExitArea) {
      return;
    }

    clearOpenTimer();

    const collapseMode = getCollapseMode();
    if (currentMode !== collapseMode && currentMode !== "clipboard-prompt" && !closeTimer) {
      closeTimer = setTimeout(() => {
        closeTimer = undefined;

        if (options.getCurrentMode?.() !== collapseMode && !options.isPointerInsideCard?.(hoverDetection.exitPadding)) {
          options.requestIslandMode?.(collapseMode);
        }
      }, hoverDetection.closeDelay);
    }
  }

  const loop = createAdaptiveLoop(hoverDetection, tick, isEngaged);

  function stop() {
    loop.stop();
    clearTimers();
  }

  return {
    clearTimers,
    start: loop.start,
    stop,
    wake: loop.wake
  };
}

function createSystemHoverController(options = {}) {
  const hoverDetection = options.hoverDetection;
  let closeTimer;

  function clearCloseTimer() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function isEngaged() {
    const currentMode = options.getCurrentMode?.() || "idle";
    return Boolean(closeTimer) || currentMode !== "idle" || isPointerNear(options, hoverDetection);
  }

  function tick() {
    options.updateMousePassthrough?.();

    const insideExitArea = Boolean(options.isPointerInsideCard?.(hoverDetection.exitPadding));
    if (insideExitArea) {
      clearCloseTimer();
      return;
    }

    const currentMode = options.getCurrentMode?.() || "idle";
    if (currentMode !== "idle" && !closeTimer) {
      closeTimer = setTimeout(
        () => {
          closeTimer = undefined;

          if (options.getCurrentMode?.() !== "idle" && !options.isPointerInsideCard?.(hoverDetection.exitPadding)) {
            options.requestIslandMode?.("idle");
          }
        },
        currentMode === "expanded" ? 220 : hoverDetection.closeDelay
      );
    }
  }

  const loop = createAdaptiveLoop(hoverDetection, tick, isEngaged);

  function stop() {
    loop.stop();
    clearCloseTimer();
  }

  return {
    clearCloseTimer,
    start: loop.start,
    stop,
    wake: loop.wake
  };
}

module.exports = {
  createAdaptiveLoop,
  createMainHoverController,
  createSystemHoverController
};
