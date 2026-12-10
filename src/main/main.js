// Must run before any module destructures child_process (see diagnostics/spawn-counter.js).
require("./diagnostics/spawn-counter").install();
require("./main-process");
