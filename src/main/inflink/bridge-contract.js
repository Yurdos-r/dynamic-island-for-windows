const BRIDGE_HOST = "127.0.0.1";
const BRIDGE_PORT = 32147;
const BRIDGE_PATH = "/dynamic-island-bridge";
const BRIDGE_TOKEN_HEADER = "X-Dynamic-Island-Bridge-Token";
const FILE_BRIDGE_VERSION = 2;
// The BetterNCM plugin resolves "./dynamic-island-bridge" against BetterNCM's data
// directory, so that is where the token and file-bridge payloads must live.
const BETTERNCM_DEFAULT_ROOT = "C:\\betterncm";
const BRIDGE_DIR_NAME = "dynamic-island-bridge";
const FILE_SNAPSHOT_NAME = "snapshot.json";
const FILE_COMMAND_NAME = "command.json";
const FILE_RESULT_NAME = "result.json";
const TOKEN_FILE_NAME = "bridge-token.json";
const COMMAND_TIMEOUT_MS = 2200;
// Plugin 0.6.0 pushes on change plus a 3 s heartbeat; allow for one missed beat.
const SNAPSHOT_MAX_AGE_MS = 8000;
const FILE_RESULT_POLL_INTERVAL_MS = 120;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_LYRIC_LINES = 120;

module.exports = {
  BRIDGE_HOST,
  BRIDGE_PORT,
  BRIDGE_PATH,
  BRIDGE_TOKEN_HEADER,
  FILE_BRIDGE_VERSION,
  BETTERNCM_DEFAULT_ROOT,
  BRIDGE_DIR_NAME,
  FILE_SNAPSHOT_NAME,
  FILE_COMMAND_NAME,
  FILE_RESULT_NAME,
  TOKEN_FILE_NAME,
  COMMAND_TIMEOUT_MS,
  SNAPSHOT_MAX_AGE_MS,
  FILE_RESULT_POLL_INTERVAL_MS,
  MAX_BODY_BYTES,
  MAX_LYRIC_LINES
};
