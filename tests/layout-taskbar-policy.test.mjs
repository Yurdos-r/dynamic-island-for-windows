import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createLayoutTaskbarPolicy } = require("../src/main/window/layout-taskbar-policy");

describe("layout taskbar policy", () => {
  it("restores the system window position when switching from top-center back to classic", () => {
    const state = {
      layout: "top-center",
      systemMonitorEnabled: true,
      keyboardLockHintsEnabled: true,
      taskbarVisible: true
    };
    const repositionMainWindow = vi.fn();
    const showSystemWindow = vi.fn();
    const systemWindow = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    };

    const policy = createLayoutTaskbarPolicy({
      getLayout: () => state.layout,
      setLayoutValue: (value) => {
        state.layout = value;
      },
      getSystemMonitorEnabled: () => state.systemMonitorEnabled,
      getKeyboardLockHintsEnabled: () => state.keyboardLockHintsEnabled,
      getTaskbarVisible: () => state.taskbarVisible,
      getSystemWindow: () => systemWindow,
      isSystemRendererReady: () => true,
      repositionMainWindow,
      showSystemWindow
    });

    expect(policy.applyLayout("classic")).toBe("classic");

    expect(repositionMainWindow).toHaveBeenCalledTimes(1);
    expect(showSystemWindow).toHaveBeenCalledTimes(1);
  });
});

describe("system window presence", () => {
  function createPolicy({ layout = "classic", systemMonitorEnabled = true, systemWindow } = {}) {
    const state = { layout, systemMonitorEnabled, taskbarVisible: true, systemWindow };
    const createSystemWindow = vi.fn();
    const closeSystemWindow = vi.fn();
    const showSystemWindow = vi.fn();
    const policy = createLayoutTaskbarPolicy({
      getLayout: () => state.layout,
      setLayoutValue: (value) => {
        state.layout = value;
      },
      getSystemMonitorEnabled: () => state.systemMonitorEnabled,
      setSystemMonitorEnabledValue: (value) => {
        state.systemMonitorEnabled = value;
      },
      getTaskbarVisible: () => state.taskbarVisible,
      getSystemWindow: () => state.systemWindow,
      createSystemWindow,
      closeSystemWindow,
      showSystemWindow
    });
    return { policy, createSystemWindow, closeSystemWindow, showSystemWindow };
  }

  const liveWindow = { isDestroyed: () => false, webContents: { send: vi.fn() } };

  it("closes the system window when switching to the top-center layout", () => {
    const { policy, closeSystemWindow, createSystemWindow } = createPolicy({ systemWindow: liveWindow });

    policy.applyLayout("top-center");

    expect(closeSystemWindow).toHaveBeenCalledTimes(1);
    expect(createSystemWindow).not.toHaveBeenCalled();
  });

  it("closes it when the system monitor is turned off", () => {
    const { policy, closeSystemWindow } = createPolicy({ systemWindow: liveWindow });

    policy.applySystemMonitorEnabled(false);

    expect(closeSystemWindow).toHaveBeenCalledTimes(1);
  });

  it("creates it when it should show and does not exist yet", () => {
    const { policy, createSystemWindow, showSystemWindow } = createPolicy({ layout: "top-center" });

    policy.applyLayout("classic");

    expect(createSystemWindow).toHaveBeenCalledTimes(1);
    expect(showSystemWindow).not.toHaveBeenCalled();
  });
});
