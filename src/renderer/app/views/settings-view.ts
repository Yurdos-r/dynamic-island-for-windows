import { CLAWD_MOOD_LABELS, CLAWD_MOODS } from "../agents/agent-icons";
import { createElement, createIcon } from "../dom";
import {
  GLASS_INTENSITY_OPTIONS,
  GLASS_STYLE_OPTIONS,
  LAYOUT_OPTIONS,
  SETTINGS_NAV_ITEMS
} from "../state";

export function buildSettingsLayer() {
  const settingsLayer = createElement("main", {
    className: "island-layer settings-layer",
    attributes: { "aria-label": "设置" }
  });

  // ——— 设置中心（hub）：标题 + 三个二级页导航 ———
  const settingsHub = createElement("section", {
    className: "settings-hub",
    attributes: { "data-settings-view": "hub", "aria-label": "设置" }
  });
  const hubHeader = createElement("header", { className: "settings-header" });
  hubHeader.append(createElement("div", { className: "settings-title", text: "设置" }));
  const hubNav = createElement("div", {
    className: "settings-nav",
    attributes: { role: "list" }
  });
  SETTINGS_NAV_ITEMS.forEach((item) => {
    const row = createElement("button", {
      className: "settings-nav-item",
      attributes: { type: "button", role: "listitem", "aria-label": item.label },
      dataset: { action: "settings-nav", page: item.page }
    });
    const copy = createElement("span", { className: "settings-nav-copy" });
    copy.append(
      createElement("strong", { text: item.label }),
      createElement("small", { text: item.hint })
    );
    const chevron = createElement("span", {
      className: "settings-nav-chevron",
      attributes: { "aria-hidden": "true" }
    });
    chevron.append(createIcon("chevron-right", ""));
    row.append(copy, chevron);
    hubNav.append(row);
  });
  settingsHub.append(hubHeader, hubNav);

  // 二级页统一的返回标题栏构造器。backPage：返回到哪一页（默认设置中心）。
  const buildSubHeader = (title: string, backPage = "hub") => {
    const header = createElement("header", { className: "settings-header settings-sub-header" });
    const back = createElement("button", {
      className: "settings-back",
      attributes: { type: "button", "aria-label": backPage === "hub" ? "返回设置" : "返回" },
      dataset: { action: "settings-back", backPage }
    });
    back.append(createIcon("chevron-left", "返回"));
    header.append(back, createElement("div", { className: "settings-title", text: title }));
    return header;
  };

  // ——— 二级页：外观（玻璃风格 + 强度） ———
  const appearancePage = createElement("section", {
    className: "settings-page settings-page-appearance",
    attributes: { "data-settings-view": "appearance", "aria-label": "外观设置" }
  });
  const settingsOptions = createElement("div", {
    className: "settings-options",
    attributes: { role: "radiogroup", "aria-label": "玻璃风格" }
  });
  GLASS_STYLE_OPTIONS.forEach((option) => {
    const card = createElement("button", {
      className: "settings-option",
      attributes: {
        type: "button",
        role: "radio",
        "aria-checked": "false",
        "aria-label": option.label
      },
      dataset: {
        action: "set-glass",
        glass: option.id
      }
    });
    const preview = createElement("span", {
      className: `settings-option-preview glass-preview-${option.id}`,
      attributes: { "aria-hidden": "true" }
    });
    const copy = createElement("span", { className: "settings-option-copy" });
    copy.append(
      createElement("strong", { text: option.label }),
      createElement("small", { text: option.hint })
    );
    card.append(preview, copy);
    settingsOptions.append(card);
  });

  const intensityRow = createElement("div", {
    className: "settings-intensity",
    attributes: { role: "radiogroup", "aria-label": "玻璃强度" }
  });
  GLASS_INTENSITY_OPTIONS.forEach((option) => {
    intensityRow.append(
      createElement("button", {
        className: "settings-intensity-option",
        text: option.label,
        attributes: {
          type: "button",
          role: "radio",
          "aria-checked": "false",
          "aria-label": `玻璃强度：${option.label}`
        },
        dataset: {
          action: "set-intensity",
          intensity: option.id
        }
      })
    );
  });

  const intensityLabel = createElement("div", {
    className: "settings-section-label",
    text: "强度"
  });
  appearancePage.append(buildSubHeader("外观"), settingsOptions, intensityLabel, intensityRow);

  // ——— 二级页：布局（胶囊呈现方式） ———
  const layoutPage = createElement("section", {
    className: "settings-page settings-page-layout",
    attributes: { "data-settings-view": "layout", "aria-label": "布局设置" }
  });
  const layoutOptions = createElement("div", {
    className: "settings-options settings-options-layout",
    attributes: { role: "radiogroup", "aria-label": "胶囊布局" }
  });
  LAYOUT_OPTIONS.forEach((option) => {
    const card = createElement("button", {
      className: "settings-option",
      attributes: {
        type: "button",
        role: "radio",
        "aria-checked": "false",
        "aria-label": option.label
      },
      dataset: {
        action: "set-layout",
        layout: option.id
      }
    });
    const preview = createElement("span", {
      className: `settings-option-preview layout-preview-${option.id}`,
      attributes: { "aria-hidden": "true" }
    });
    const copy = createElement("span", { className: "settings-option-copy" });
    copy.append(
      createElement("strong", { text: option.label }),
      createElement("small", { text: option.hint })
    );
    card.append(preview, copy);
    layoutOptions.append(card);
  });
  layoutPage.append(buildSubHeader("布局"), layoutOptions);

  // ——— 二级页：系统（监控 + 启动项） ———
  const monitorPage = createElement("section", {
    className: "settings-page settings-page-monitor",
    attributes: { "data-settings-view": "monitor", "aria-label": "系统设置" }
  });
  const monitorToggle = createElement("button", {
    className: "settings-toggle",
    attributes: {
      type: "button",
      role: "switch",
      "aria-checked": "false",
      "aria-label": "系统监控"
    },
    dataset: { action: "toggle-system-monitor" }
  });
  const monitorToggleCopy = createElement("span", { className: "settings-toggle-copy" });
  monitorToggleCopy.append(
    createElement("strong", { text: "系统监控" }),
    createElement("small", { text: "显示 CPU / 内存 / GPU / 磁盘 读数" })
  );
  const monitorToggleTrack = createElement("span", {
    className: "settings-toggle-track",
    attributes: { "aria-hidden": "true" }
  });
  monitorToggleTrack.append(createElement("span", { className: "settings-toggle-thumb" }));
  monitorToggle.append(monitorToggleCopy, monitorToggleTrack);
  const argusToggle = createElement("button", {
    className: "settings-toggle",
    attributes: {
      type: "button",
      role: "switch",
      "aria-checked": "false",
      "aria-label": "使用 Argus 数据"
    },
    dataset: { action: "toggle-system-argus" }
  });
  const argusToggleCopy = createElement("span", { className: "settings-toggle-copy" });
  argusToggleCopy.append(
    createElement("strong", { text: "使用 Argus 数据" }),
    createElement("small", { text: "CPU / 内存 / GPU 读数及温度，未运行时用内置读数" })
  );
  const argusToggleTrack = createElement("span", {
    className: "settings-toggle-track",
    attributes: { "aria-hidden": "true" }
  });
  argusToggleTrack.append(createElement("span", { className: "settings-toggle-thumb" }));
  argusToggle.append(argusToggleCopy, argusToggleTrack);
  const keyboardToggle = createElement("button", {
    className: "settings-toggle",
    attributes: {
      type: "button",
      role: "switch",
      "aria-checked": "false",
      "aria-label": "键盘状态提示"
    },
    dataset: { action: "toggle-keyboard-lock-hints" }
  });
  const keyboardToggleCopy = createElement("span", { className: "settings-toggle-copy" });
  keyboardToggleCopy.append(
    createElement("strong", { text: "键盘状态提示" }),
    createElement("small", { text: "Caps Lock / Num Lock 变化时短暂提示" })
  );
  const keyboardToggleTrack = createElement("span", {
    className: "settings-toggle-track",
    attributes: { "aria-hidden": "true" }
  });
  keyboardToggleTrack.append(createElement("span", { className: "settings-toggle-thumb" }));
  keyboardToggle.append(keyboardToggleCopy, keyboardToggleTrack);
  const startupToggle = createElement("button", {
    className: "settings-toggle",
    attributes: {
      type: "button",
      role: "switch",
      "aria-checked": "false",
      "aria-label": "开机自启动"
    },
    dataset: { action: "toggle-startup" }
  });
  const startupToggleCopy = createElement("span", { className: "settings-toggle-copy" });
  startupToggleCopy.append(
    createElement("strong", { text: "开机自启动" }),
    createElement("small", { text: "登录 Windows 后自动启动动态岛" })
  );
  const startupToggleTrack = createElement("span", {
    className: "settings-toggle-track",
    attributes: { "aria-hidden": "true" }
  });
  startupToggleTrack.append(createElement("span", { className: "settings-toggle-thumb" }));
  startupToggle.append(startupToggleCopy, startupToggleTrack);
  // Four toggles fill the 324 px settings card, so this page has no hint line.
  monitorPage.append(buildSubHeader("系统"), monitorToggle, argusToggle, keyboardToggle, startupToggle);

  // Agent 页里进入 Clawd 动作页的一行（样式同设置中心的导航项）。
  const buildClawdEntry = () => {
    const row = createElement("button", {
      className: "settings-nav-item",
      attributes: { type: "button", "aria-label": "Clawd 动作" },
      dataset: { action: "settings-nav", page: "clawd" }
    });
    const copy = createElement("span", { className: "settings-nav-copy" });
    copy.append(createElement("strong", { text: "Clawd 动作" }), createElement("small", { text: "胶囊里的小人，每个状态选一个动作" }));
    const chevron = createElement("span", { className: "settings-nav-chevron", attributes: { "aria-hidden": "true" } });
    chevron.append(createIcon("chevron-right", ""));
    row.append(copy, chevron);
    return row;
  };

  // ——— 二级页：Agent（AI 编程助手监控） ———
  const agentsPage = createElement("section", {
    className: "settings-page settings-page-agents",
    attributes: { "data-settings-view": "agents", "aria-label": "Agent 设置" }
  });
  const buildToggle = (action: string, label: string, hint: string) => {
    const toggle = createElement("button", {
      className: "settings-toggle",
      attributes: { type: "button", role: "switch", "aria-checked": "false", "aria-label": label },
      dataset: { action }
    });
    const copy = createElement("span", { className: "settings-toggle-copy" });
    copy.append(createElement("strong", { text: label }), createElement("small", { text: hint }));
    const track = createElement("span", { className: "settings-toggle-track", attributes: { "aria-hidden": "true" } });
    track.append(createElement("span", { className: "settings-toggle-thumb" }));
    toggle.append(copy, track);
    return toggle;
  };
  agentsPage.append(
    buildSubHeader("Agent"),
    buildToggle("toggle-agent-monitor", "Agent 状态", "Claude Code / Codex / T3 / Antigravity / DeepSeek / ZCode"),
    buildToggle("toggle-agent-webhook", "接收 Hook 推送", "本机 127.0.0.1:47890，状态更新更及时"),
    buildClawdEntry(),
    createElement("p", {
      className: "settings-toggle-hint",
      text: "只读取各 Agent 自己的日志与数据库，不修改任何配置。空闲胶囊会显示任务标题，录屏或共享屏幕时可在此关闭。"
    })
  );

  // ——— 三级页：Clawd 动作（每个状态选一个动作；选项由 settings-sync 按需填充） ———
  const clawdPage = createElement("section", {
    className: "settings-page settings-page-clawd",
    attributes: { "data-settings-view": "clawd", "aria-label": "Clawd 动作" }
  });
  const clawdTabs = createElement("div", {
    className: "clawd-tabs",
    attributes: { role: "tablist", "aria-label": "Agent 状态" }
  });
  CLAWD_MOODS.forEach((mood) => {
    clawdTabs.append(
      createElement("button", {
        className: "clawd-tab",
        text: CLAWD_MOOD_LABELS[mood],
        attributes: { type: "button", role: "tab", "aria-selected": "false" },
        dataset: { action: "clawd-tab", mood }
      })
    );
  });
  clawdPage.append(
    buildSubHeader("Clawd 动作", "agents"),
    clawdTabs,
    createElement("div", { className: "clawd-grid", attributes: { role: "radiogroup", "aria-label": "Clawd 动作" } }),
    createElement("p", {
      className: "settings-toggle-hint clawd-credit",
      text: "Clawd 像素动画：风花叶（khiqwq/clawd-400）· CC BY 4.0"
    })
  );

  settingsLayer.append(settingsHub, appearancePage, layoutPage, monitorPage, agentsPage, clawdPage);

  // 顶部居中布局下，系统监控以独立卡片态嵌入主胶囊。

  return settingsLayer;
}
