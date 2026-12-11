import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

// The real electron module is the path to its binary when imported from Node.
vi.mock("electron", () => ({ BrowserWindow: class {}, screen: {} }));

const { createIslandWindowManager } = await import("../src/main/window/window-manager");

class FakeWindow extends EventEmitter {
  constructor(bounds) {
    super();
    this.bounds = { ...bounds };
    this.destroyed = false;
    this.visible = false;
    this.showCount = 0;
    this.closed = false;
    this.shapes = [];
    this.ignoreMouse = [];
    this.sent = [];
    const contents = new EventEmitter();
    contents.send = (channel, payload) => this.sent.push([channel, payload]);
    this.webContents = contents;
  }
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
  show() {
    this.showCount += 1;
    this.visible = true;
  }
  showInactive() {
    this.show();
  }
  hide() {
    this.visible = false;
  }
  close() {
    this.closed = true;
    this.destroyed = true;
    this.emit("closed");
  }
  getBounds() {
    return { ...this.bounds };
  }
  setBounds(bounds) {
    this.bounds = { ...bounds };
  }
  setShape(rects) {
    this.shapes.push(rects);
  }
  setIgnoreMouseEvents(ignore) {
    this.ignoreMouse.push(ignore);
  }
  setAlwaysOnTop() {}
  moveTop() {}
  getOpacity() {
    return 1;
  }
}

const display = {
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1032 }
};

function createManager(initialUiSettings = {}) {
  const created = [];
  const loaded = [];
  const monitorRunning = [];
  const manager = createIslandWindowManager({
    initialUiSettings,
    onSystemMonitorRunningChange: (enabled) => monitorRunning.push(enabled),
    loadRendererEntry: (_win, page) => loaded.push(page),
    preloadPath: "preload.js",
    screen: {
      getCursorScreenPoint: () => ({ x: 5000, y: 5000 }),
      getDisplayNearestPoint: () => display,
      getPrimaryDisplay: () => display
    },
    createBrowserWindow: ({ width, height, position }) => {
      const win = new FakeWindow({ ...position, width, height });
      created.push(win);
      return win;
    }
  });
  return { manager, created, loaded, monitorRunning };
}

describe("island window manager", () => {
  it("starts the system monitor with the island in the top-center layout, where no system window exists", () => {
    const { manager, created, monitorRunning } = createManager({ layout: "top-center", systemMonitorEnabled: true });
    manager.createWindow();
    manager.handleMainRendererReady();

    expect(created).toHaveLength(1);
    expect(monitorRunning).toEqual([true]);
    manager.dispose();
  });

  it("creates the main window once, centered at the top, and reuses it", () => {
    const { manager, created, loaded } = createManager({ layout: "top-center" });

    const first = manager.createWindow();
    const second = manager.createWindow();

    expect(first).toBe(second);
    expect(created).toHaveLength(1);
    expect(loaded).toEqual(["index.html"]);
    expect(created[0].bounds.y).toBe(2);
    expect(created[0].bounds.x + created[0].bounds.width / 2).toBe(960);
    // Reuse shows it again.
    expect(created[0].showCount).toBe(1);
  });

  it("shows the main window when its renderer is ready and routes snapshots to it", () => {
    const { manager, created } = createManager({ layout: "top-center" });
    manager.createWindow();
    const win = created[0];

    manager.handleMediaSnapshot({ active: true });
    expect(win.sent).toEqual([]);

    manager.handleMainRendererReady();
    expect(win.visible).toBe(true);
    expect(win.sent.map(([channel]) => channel)).toContain("island:layout-changed");

    manager.handleMediaSnapshot({ active: true, title: "Song" });
    manager.handleSystemSnapshot({ cpuPercent: 3 });
    const channels = win.sent.map(([channel]) => channel);
    expect(channels).toContain("media:update");
    expect(channels).toContain("system:update");
    manager.dispose();
  });

  it("creates the system window only in the classic layout with the monitor on, and closes it otherwise", () => {
    const { manager, created, loaded } = createManager({ layout: "top-center", systemMonitorEnabled: true });
    manager.createWindow();
    manager.handleMainRendererReady();

    expect(manager.ensureSystemWindow()).toBeUndefined();

    manager.applyLayout("classic");
    expect(loaded).toEqual(["index.html", "system.html"]);
    const systemWindow = created[1];
    expect(manager.createSystemWindow()).toBe(systemWindow);

    manager.applySystemMonitorEnabled(false);
    expect(systemWindow.closed).toBe(true);
    expect(manager.ensureSystemWindow()).toBeUndefined();
    manager.dispose();
  });

  it("only moves the system capsule between idle, hover and expanded", () => {
    const { manager, created } = createManager({ layout: "classic" });
    manager.createWindow();
    manager.ensureSystemWindow();
    created[1].visible = true;
    manager.handleSystemRendererReady();

    expect(manager.resizeSystemIsland("hover")).toBe("hover");
    expect(manager.resizeSystemIsland("settings")).toBe("idle");
    expect(manager.resizeSystemIsland("expanded")).toBe("expanded");
    manager.dispose();
  });

  it("collapses media modes to idle when no media is active", () => {
    const { manager } = createManager({ layout: "top-center" });
    manager.createWindow();
    manager.handleMainRendererReady();

    expect(manager.resizeIsland("expanded")).toBe("idle");
    manager.handleMediaSnapshot({ active: true });
    expect(manager.resizeIsland("expanded")).toBe("expanded");
    expect(manager.resizeIsland("clipboard")).toBe("clipboard");
    manager.dispose();
  });
});
