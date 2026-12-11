import type { AgentsSnapshot } from "../../../shared/contracts";
import type { IslandUpdateHandlerOptions } from "./update-handler-types";

export function createAgentsUpdateHandler(options: IslandUpdateHandlerOptions) {
  const { runtime, actions } = options;

  function handleAgentsUpdate(snapshot: AgentsSnapshot) {
    runtime.agentsSnapshot = {
      available: snapshot?.available === true,
      agents: Array.isArray(snapshot?.agents) ? snapshot.agents : [],
      sources: Array.isArray(snapshot?.sources) ? snapshot.sources : [],
      updatedAt: Number(snapshot?.updatedAt) || Date.now()
    };
    // The card closes itself once nothing is left to show.
    if (runtime.mode === "agents" && runtime.agentsSnapshot.agents.length === 0) {
      actions.setMode("idle");
    }
    actions.queueSync();
  }

  return handleAgentsUpdate;
}
