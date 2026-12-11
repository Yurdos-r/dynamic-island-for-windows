import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, sanitizeUiSettings } from "../src/main/settings-store";

vi.mock("electron", () => ({
  app: {
    getPath: () => ""
  }
}));


describe("ui settings store", () => {
  it("enables keyboard lock hints by default", () => {
    expect(DEFAULT_SETTINGS.keyboardLockHintsEnabled).toBe(true);
    expect(sanitizeUiSettings({})).toMatchObject({
      layout: "top-center",
      systemMonitorEnabled: true,
      keyboardLockHintsEnabled: true,
      startupEnabled: false
    });
  });

  it("accepts only boolean keyboard lock hint values", () => {
    expect(sanitizeUiSettings({ keyboardLockHintsEnabled: false }).keyboardLockHintsEnabled).toBe(false);
    expect(sanitizeUiSettings({ keyboardLockHintsEnabled: true }).keyboardLockHintsEnabled).toBe(true);
    expect(sanitizeUiSettings({ keyboardLockHintsEnabled: "false" }).keyboardLockHintsEnabled).toBe(true);
  });

  it("turns the agent monitor on and its webhook off by default", () => {
    expect(sanitizeUiSettings({})).toMatchObject({ agentMonitorEnabled: true, agentWebhookEnabled: false });
    expect(sanitizeUiSettings({ agentMonitorEnabled: false, agentWebhookEnabled: true })).toMatchObject({
      agentMonitorEnabled: false,
      agentWebhookEnabled: true
    });
    expect(sanitizeUiSettings({ agentMonitorEnabled: "no", agentWebhookEnabled: 1 })).toMatchObject({
      agentMonitorEnabled: true,
      agentWebhookEnabled: false
    });
  });
});
