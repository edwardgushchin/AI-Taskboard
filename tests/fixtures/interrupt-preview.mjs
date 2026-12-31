import { ChildProcess } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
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

// Only the submitted tree contains the new file. Exclude the separate baseline scan.
ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, options);
  if (options.file === deslopBinary && options.args.includes("--lang") &&
      existsSync(join(options.cwd, "submitted.ts"))) {
    this.once("spawn", () => {
      const [run] = readCheckLog(profile, project, snapshot.taskId, {}).runs;
      appendFileSync(join(tmpdir(), "launches"), run.name + "\n");
      if (run.name !== "Second") {
        return;
      }
      if (stop === "board") {
        this.prependOnceListener("close", () => process.exit(42));
        this.kill();
      } else if (stop === "agent") {
        controller.abort();
      }
    });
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
