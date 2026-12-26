const { ChildProcess } = require("node:child_process");

// --require runs in the coordinator and again in each test process.
// Only the coordinator starts isolated files without a console to inherit.
if (String(process.ppid) === process.env.TEST_RUN_OWNER) {
  // node:test captures spawn before preloads run.
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    if (options.file === process.execPath && options.envPairs?.includes("NODE_TEST_CONTEXT=child-v8")) {
      options.windowsHide = true;
    }
    return spawn.call(this, options);
  };
}
