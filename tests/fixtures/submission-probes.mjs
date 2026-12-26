import { ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
  const lock = new DatabaseSync(join(tmpdir(), "board", ".tasks", ".lock.sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    appendFileSync(join(tmpdir(), "probes"), "board locked\n");
    throw error;
  } finally {
    lock.close();
  }
  const endpoint = process.platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";
  const output = command === "context" ? JSON.stringify(endpoint) : "linux/amd64 26";
  options.file = process.execPath;
  options.args = [process.execPath, "-e", command === "image" ? "process.exit(1)" : "console.log(" + JSON.stringify(output) + ")"];
  return spawn.call(this, options);
};
