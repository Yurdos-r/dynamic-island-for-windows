import { install } from "./diagnostics/spawn-counter";

// Install the spawn counter before the rest of the main process is loaded:
// main-process starts its spawn-count reporting at load time. A static import
// would be hoisted above install(), so main-process is required here instead.
install();
require("./main-process");
