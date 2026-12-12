import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { isIslandLayout, type UiSettings } from "../shared/contracts";

// 持久化 UI 偏好（布局 + 系统监控开关）。这些会影响主进程建窗/定位，必须在建窗前
// 同步读到，否则启动会闪一下错误布局——所以放主进程 JSON，而非 renderer localStorage。
// 玻璃风格/强度无主进程需求，仍由 renderer localStorage 保管（见 renderer/main.ts）。

const SETTINGS_FILE_NAME = "ui-settings.json";
const VALID_LAYOUTS: ReadonlySet<string> = new Set(["classic", "top-center"]);
const DEFAULT_SETTINGS: Readonly<UiSettings> = Object.freeze({
  layout: "top-center",
  systemMonitorEnabled: true,
  keyboardLockHintsEnabled: true,
  startupEnabled: false,
  agentMonitorEnabled: true,
  agentWebhookEnabled: false,
  systemArgusEnabled: false
});

function getSettingsPath() {
  return path.join(app.getPath("userData"), SETTINGS_FILE_NAME);
}

// 把任意来源（磁盘 JSON 或 IPC patch）收敛到白名单内的合法值，未知键直接丢弃。
function sanitize(input: unknown): UiSettings {
  const result: UiSettings = { ...DEFAULT_SETTINGS };

  if (input && typeof input === "object") {
    const raw = input as Partial<Record<keyof UiSettings, unknown>>;
    if (isIslandLayout(raw.layout)) {
      result.layout = raw.layout;
    }

    if (typeof raw.systemMonitorEnabled === "boolean") {
      result.systemMonitorEnabled = raw.systemMonitorEnabled;
    }

    if (typeof raw.keyboardLockHintsEnabled === "boolean") {
      result.keyboardLockHintsEnabled = raw.keyboardLockHintsEnabled;
    }

    if (typeof raw.startupEnabled === "boolean") {
      result.startupEnabled = raw.startupEnabled;
    }

    if (typeof raw.agentMonitorEnabled === "boolean") {
      result.agentMonitorEnabled = raw.agentMonitorEnabled;
    }

    if (typeof raw.agentWebhookEnabled === "boolean") {
      result.agentWebhookEnabled = raw.agentWebhookEnabled;
    }

    if (typeof raw.systemArgusEnabled === "boolean") {
      result.systemArgusEnabled = raw.systemArgusEnabled;
    }
  }

  return result;
}

function readUiSettings(): UiSettings {
  try {
    const text = fs.readFileSync(getSettingsPath(), "utf8");
    return sanitize(JSON.parse(text));
  } catch {
    // 缺失/损坏/首次启动：回退默认，绝不让设置读取阻塞建窗。
    return { ...DEFAULT_SETTINGS };
  }
}

// 合并写回：先读现有值，叠加 patch 中的合法字段，再整体落盘。返回合并后的最新值。
function writeUiSettings(patch: Partial<UiSettings>): UiSettings {
  const merged = sanitize({ ...readUiSettings(), ...patch });

  try {
    fs.writeFileSync(getSettingsPath(), JSON.stringify(merged, null, 2), "utf8");
  } catch {
    // Best-effort：写失败时本次会话仍按 merged 生效，下次启动回退默认。
  }

  return merged;
}

export {
  DEFAULT_SETTINGS,
  sanitize as sanitizeUiSettings,
  VALID_LAYOUTS,
  readUiSettings,
  writeUiSettings
};
