#!/usr/bin/env node
// Optional Claude Code hook forwarder for the island's agent monitor.
// Reads the hook JSON from stdin and POSTs it to the local webhook
// (127.0.0.1:47890, on only while "接收 Hook 推送" is enabled in settings).
// It never blocks Claude: 800 ms timeout, always exits 0, prints nothing.
//
// Adapted from agent-island's scripts/claude-hook.mjs
// (https://github.com/Catabaka/agent-island, MIT). See docs/agent-monitor.md.
const port = process.env.DYNAMIC_ISLAND_AGENT_PORT || process.env.AGENT_ISLAND_PORT || 47890;
let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (body += chunk));
process.stdin.on("end", async () => {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    await fetch(`http://127.0.0.1:${port}/api/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body || "{}",
      signal: controller.signal
    });
    clearTimeout(timer);
  } catch {
    // Island not running or webhook off: ignore.
  }
  process.exit(0);
});
