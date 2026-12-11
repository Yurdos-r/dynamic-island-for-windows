interface ModeResolutionState {
  privacyActive: boolean;
  systemMediaActive: boolean;
}

interface CardAvailability {
  hasClipboardCard: boolean;
  hasMusicCard: boolean;
  hasPrivacyIsland: boolean;
  hasAgentsCard: boolean;
  hasSystemCard: boolean;
  systemMediaActive: boolean;
}

export function resolveRendererModeForMediaState(nextMode: IslandMode, state: ModeResolutionState) {
  if (
    nextMode === "clipboard" ||
    nextMode === "clipboard-prompt" ||
    nextMode === "keyboard-lock" ||
    nextMode === "settings" ||
    nextMode === "system" ||
    nextMode === "agents"
  ) {
    return nextMode;
  }

  if (nextMode === "privacy" || nextMode === "privacy-expanded") {
    return state.privacyActive ? nextMode : "idle";
  }

  if (nextMode === "hover" || nextMode === "expanded") {
    return state.systemMediaActive ? nextMode : "idle";
  }

  return nextMode;
}

export function getAvailableCardModesForState(availability: CardAvailability): IslandMode[] {
  const modes: IslandMode[] = [];

  if (availability.hasMusicCard) {
    modes.push("expanded");
  }

  if (availability.hasPrivacyIsland) {
    modes.push("privacy-expanded");
  }

  if (availability.hasAgentsCard) {
    modes.push("agents");
  }

  if (availability.hasClipboardCard) {
    modes.push("clipboard");
  }

  if (availability.hasSystemCard && !availability.systemMediaActive) {
    modes.push("system");
  }

  return modes;
}

export function isCardMode(mode: IslandMode) {
  return (
    mode === "expanded" ||
    mode === "privacy-expanded" ||
    mode === "clipboard" ||
    mode === "settings" ||
    mode === "system" ||
    mode === "agents"
  );
}

export function isTransparentIdleMode(mode: IslandMode) {
  return mode === "idle" || mode === "peek" || mode === "clipboard-prompt";
}

export function isCapsuleMode(mode: IslandMode) {
  return (
    mode === "idle" ||
    mode === "peek" ||
    mode === "hover" ||
    mode === "keyboard-lock" ||
    mode === "privacy" ||
    mode === "clipboard-prompt"
  );
}
