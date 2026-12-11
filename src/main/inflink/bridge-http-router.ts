import { BRIDGE_PATH } from "./bridge-contract";
import { createPublicCommand, normalizeBridgeSnapshot, normalizeFavoriteState } from "./bridge-normalizer";
import { readJsonBody, sendJson, setCorsHeaders } from "./http-utils";
import { hasValidRequestBridgeToken } from "./bridge-token";

import type { IncomingMessage, ServerResponse } from "node:http";
import type { MediaControlResult } from "../../shared/contracts";
import type { BridgeRuntime, PendingBridgeCommand } from "./bridge-runtime";
import { asRecord, errorMessage as getErrorMessage } from "../util";

const MAX_LONG_POLL_MS = 30000;

type PublicCommand = ReturnType<typeof createPublicCommand>;

interface BridgeHttpRouterOptions {
  runtime: BridgeRuntime;
  host?: string;
  port?: number;
  getSnapshot?: () => unknown;
  bridgeToken?: string;
  fileBridgeDirs?: string[];
}

function createBridgeHttpRouter(options: BridgeHttpRouterOptions) {
  const runtime = options.runtime;
  const host = options.host || "127.0.0.1";
  const port = Number.isFinite(options.port) ? Number(options.port) : 32147;
  const getSnapshot = options.getSnapshot ?? (() => ({ available: false, active: false }));
  const bridgeToken = typeof options.bridgeToken === "string" ? options.bridgeToken : "";
  const fileBridgeDirs = Array.isArray(options.fileBridgeDirs) ? options.fileBridgeDirs : [];

  if (!runtime) {
    throw new Error("runtime is required to create bridge HTTP router.");
  }

  const bridgeState = runtime.state;

  function sendUnauthorized(response: ServerResponse) {
    sendJson(response, 401, {
      ok: false,
      error: "Unauthorized."
    });
  }

  // GET /command?lastId=…[&waitMs=…]. Without waitMs it answers at once (what
  // plugins before 0.6.0 expect). With waitMs it holds the request until a new
  // command arrives or the wait ends, so an idle plugin makes ~2 requests a
  // minute instead of ~270. `longPoll: true` tells the plugin it can re-ask
  // immediately.
  function handleCommandRequest(_request: IncomingMessage, response: ServerResponse, url: URL) {
    const lastId = url.searchParams.get("lastId") || "";
    const waitMs = Math.min(MAX_LONG_POLL_MS, Math.max(0, Math.round(Number(url.searchParams.get("waitMs")) || 0)));
    const takeCommand = (pending: PendingBridgeCommand | undefined) => (pending && pending.id !== lastId ? createPublicCommand(pending) : null);
    const reply = (command: PublicCommand) =>
      sendJson(response, 200, {
        ok: true,
        bridge: "dynamic-island-inflink",
        command,
        longPoll: waitMs > 0
      });

    const command = takeCommand(bridgeState.pendingCommand);
    if (command || waitMs === 0) {
      reply(command);
      return;
    }

    let settled = false;
    const settle = (nextCommand: PublicCommand | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(waitTimer);
      unsubscribe();
      if (nextCommand !== undefined) {
        reply(nextCommand);
      }
    };
    const unsubscribe = runtime.onPendingCommand((pending) => {
      const nextCommand = takeCommand(pending);
      if (nextCommand) {
        settle(nextCommand);
      }
    });
    const waitTimer = setTimeout(() => settle(null), waitMs);
    // The plugin went away (NetEase closed or reloaded): drop the waiter.
    response.on?.("close", () => settle(undefined));
  }

  async function handleResultRequest(request: IncomingMessage, response: ServerResponse) {
    try {
      const payload = asRecord(await readJsonBody(request));
      const id = String(payload.id || "");
      const result: MediaControlResult = {
        ok: payload.ok === true,
        available: true,
        active: true,
        action: String(payload.type || bridgeState.pendingCommand?.type || "unknown"),
        transport: "inflink-bridge",
        id,
        error: typeof payload.error === "string" ? payload.error : "",
        favorited: normalizeFavoriteState(payload)
      };

      bridgeState.lastResult = {
        ...result,
        receivedAt: Date.now()
      };

      if (bridgeState.pendingCommand && bridgeState.pendingCommand.id === id) {
        runtime.clearPendingCommand(result);
      }

      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, 400, {
        ok: false,
        error: getErrorMessage(error)
      });
    }
  }

  async function handleSnapshotRequest(request: IncomingMessage, response: ServerResponse) {
    try {
      const payload = asRecord(await readJsonBody(request));
      const snapshot = normalizeBridgeSnapshot(payload.snapshot || payload);

      runtime.setLastSnapshot(snapshot, "http");

      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, 400, {
        ok: false,
        error: getErrorMessage(error)
      });
    }
  }

  function handleStatusRequest(_request: IncomingMessage, response: ServerResponse) {
    sendJson(response, 200, {
      ok: true,
      bridge: "dynamic-island-inflink",
      pendingCommand: createPublicCommand(bridgeState.pendingCommand),
      lastResult: bridgeState.lastResult,
      lastSnapshot: getSnapshot(),
      fileBridgeDirs,
      port
    });
  }

  function handleRequest(request: IncomingMessage, response: ServerResponse) {
    setCorsHeaders(response);

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url || "/", `http://${host}:${port}`);

    if (!hasValidRequestBridgeToken(request, bridgeToken)) {
      sendUnauthorized(response);
      return;
    }

    if (request.method === "GET" && url.pathname === `${BRIDGE_PATH}/command`) {
      handleCommandRequest(request, response, url);
      return;
    }

    if (request.method === "POST" && url.pathname === `${BRIDGE_PATH}/result`) {
      void handleResultRequest(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === `${BRIDGE_PATH}/snapshot`) {
      void handleSnapshotRequest(request, response);
      return;
    }

    if (request.method === "GET" && url.pathname === `${BRIDGE_PATH}/status`) {
      handleStatusRequest(request, response);
      return;
    }

    sendJson(response, 404, { ok: false, error: "Not found." });
  }

  return {
    handleRequest
  };
}

export {
  createBridgeHttpRouter
};
