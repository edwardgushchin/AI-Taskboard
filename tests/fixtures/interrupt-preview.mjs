import { ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readCheckLog } from "../../src/cli/check-log.ts";
import { deslopBinary } from "../../src/desktop/deslop-please.ts";
import { runPreviewChecks } from "../../src/desktop/project-check-runner.ts";

const [project, input, stop] = process.argv.slice(2);
const snapshot = JSON.parse(input);
const profile = process.env.AI_TASKBOARD_CHECK_PROFILE;
const controller = new AbortController();
const spawn = ChildProcess.prototype.spawn;

// Observe a real analyzer launch per rule. Stop after its version probe, before scanning.
ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, options);
  if (options.file === deslopBinary && options.args.includes("--version")) {
    const [run] = readCheckLog(profile, project, snapshot.taskId, {}).runs;
    appendFileSync(join(tmpdir(), "launches"), run.name + "\n");
    if (run.name === "Second" && stop) {
      this.prependOnceListener("close", () => {
        if (stop === "board") {
          process.exit(42);
        }
        controller.abort();
      });
    }
  }
  return result;
};

try {
  const results = await runPreviewChecks(profile, project, snapshot, controller.signal);
  process.stdout.write(JSON.stringify(results));
} catch (error) {
  if (!controller.signal.aborted || error.name !== "AbortError") {
    throw error;
  }
  process.exitCode = 43;
}
