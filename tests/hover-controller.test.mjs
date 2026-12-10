import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createMainHoverController } = require("../src/main/window/hover-controller");

describe("main hover controller", () => {
  it("does not collapse keyboard lock hints before their renderer timer expires", () => {
    vi.useFakeTimers();
    const requestIslandMode = vi.fn();
    const controller = createMainHoverController({
      hoverDetection: {
        enterPadding: 1,
        exitPadding: 8,
        openDelay: 24,
        closeDelay: 180,
        pollInterval: 32
      },
      getCurrentMode: () => "keyboard-lock",
      isPointerInsideCard: () => false,
      isPrivacyActive: () => false,
      requestIslandMode,
      updateMousePassthrough: () => {}
    });

    controller.start();
    vi.advanceTimersByTime(1000);
    controller.stop();

    expect(requestIslandMode).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe("adaptive hover scheduling", () => {
  const hoverDetection = {
    enterPadding: 1,
    exitPadding: 8,
    nearPadding: 120,
    openDelay: 24,
    closeDelay: 180,
    pollInterval: 32,
    idlePollInterval: 500
  };

  function createController({ mode = "idle", inside = () => false } = {}) {
    let currentMode = mode;
    const updateMousePassthrough = vi.fn();
    const requestIslandMode = vi.fn((next) => {
      currentMode = next;
    });
    const controller = createMainHoverController({
      hoverDetection,
      getCurrentMode: () => currentMode,
      isPointerInsideCard: (padding) => inside(padding),
      isPrivacyActive: () => false,
      requestIslandMode,
      updateMousePassthrough
    });
    return { controller, updateMousePassthrough, requestIslandMode, setMode: (next) => (currentMode = next) };
  }

  it("ticks at the idle rate while the island is idle and the pointer is far away", () => {
    vi.useFakeTimers();
    const { controller, updateMousePassthrough } = createController();

    controller.start();
    vi.advanceTimersByTime(32 + 2000);
    controller.stop();

    // First tick after 32 ms, then one every 500 ms: 1 + 4.
    expect(updateMousePassthrough).toHaveBeenCalledTimes(5);
    vi.useRealTimers();
  });

  it("switches to the fast rate when the pointer comes near", () => {
    vi.useFakeTimers();
    const { controller, updateMousePassthrough } = createController({ inside: (padding) => padding >= 120 });

    controller.start();
    vi.advanceTimersByTime(32 * 11);
    controller.stop();

    expect(updateMousePassthrough).toHaveBeenCalledTimes(11);
    vi.useRealTimers();
  });

  it("runs a tick immediately on wake", () => {
    vi.useFakeTimers();
    const { controller, updateMousePassthrough } = createController();

    controller.start();
    vi.advanceTimersByTime(32);
    expect(updateMousePassthrough).toHaveBeenCalledTimes(1);

    controller.wake();
    vi.advanceTimersByTime(1);
    expect(updateMousePassthrough).toHaveBeenCalledTimes(2);
    controller.stop();
    vi.useRealTimers();
  });

  it("still collapses an open island promptly after a wake, with the pointer away", () => {
    vi.useFakeTimers();
    const { controller, requestIslandMode, setMode } = createController();

    controller.start();
    vi.advanceTimersByTime(600);
    setMode("expanded");
    controller.wake();
    vi.advanceTimersByTime(1 + 180 + 32);
    controller.stop();

    expect(requestIslandMode).toHaveBeenCalledWith("idle");
    vi.useRealTimers();
  });
});
