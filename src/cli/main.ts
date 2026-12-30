#!/usr/bin/env node
import { isMainThread } from "node:worker_threads";
import { dependencyFailure } from "./dependency-failure.ts";

// Static imports in the command graph can fail before the normal CLI error handler runs.
void import("./commands.ts").catch((cause: NodeJS.ErrnoException) => {
  const message = dependencyFailure(cause.code + " " + cause.message)
    ?? "Could not load the CLI. Restore project dependencies and restart AI Taskboard.";
  if (!isMainThread) {
    throw new Error(message);
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ ok: false, error: { code: "CLI_UNAVAILABLE", message } }));
  } else {
    console.error("CLI_UNAVAILABLE: " + message);
  }
  process.exitCode = 1;
});
