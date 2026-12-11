// Small helpers for reading loosely shaped data (JSON from the helper, the
// bridge plugin, NetEase's cache files) without `any`.

export type LooseRecord = Record<string, unknown>;

// A start/stop feed of values, e.g. one island-helper topic
// (native/sidecar-sources.ts createSidecarTopicSource). onDown: the source
// went away (helper exited); values resume with the next onValue.
export interface ValueSource<T = unknown> {
  start(onValue: (value: T) => void, onDown?: () => void): unknown;
  stop(): void;
}

// Views any value as a record of unknown fields; non-objects become {}.
export function asRecord(value: unknown): LooseRecord {
  return value && typeof value === "object" ? (value as LooseRecord) : {};
}

export function isRecord(value: unknown): value is LooseRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// The value when it is a finite number (like Number.isFinite, strings are
// rejected), otherwise undefined.
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function errorDetails(error: unknown) {
  return error instanceof Error ? error.stack || error.message : String(error);
}
