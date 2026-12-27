import { ChildProcess } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Pause after the executor has checked a snapshot, before the real CLI validates it.
const gate = process.env.TEST_SUBMIT_GATE;
if (gate && process.argv.includes("submit")) {
  appendFileSync(gate, "1");
  const deadline = Date.now() + 60000;
  while (existsSync(gate + ".hold") && Date.now() < deadline) {
    await wait(25);
  }
}

const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const { file, args } = options;
  if (!/(^|[\\/])(docker|wsl|cargo|rustc|python3?)(\.exe)?$/i.test(file)) {
    return spawn.call(this, options);
  }
  const command = args.includes("context") ? "context" : args.includes("version") ? "version" : "image";
  appendFileSync(join(tmpdir(), "probes"), file + " " + command + "\n");
  if (file !== "docker") {
    throw new Error("Unexpected local probe");
  }
  const lock = new DatabaseSync(join(process.env.TEST_BOARD_ROOT ?? join(tmpdir(), "board"), ".tasks", ".lock.sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    appendFileSync(join(tmpdir(), "probes"), "board locked\n");
    throw error;
  } finally {
    lock.close();
  }
  const endpoint = process.platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";
  const image = process.env.TEST_DOCKER_IMAGE;
  const output = command === "context" ? JSON.stringify(endpoint) : command === "image" ? image : "linux/amd64 26";
  options.file = process.execPath;
  options.args = [process.execPath, "-e", output ? "console.log(" + JSON.stringify(output) + ")" : "process.exit(1)"];
  return spawn.call(this, options);
};
