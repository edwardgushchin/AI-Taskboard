// The executor also runs this function as a standalone JavaScript module.
// Keep its dependencies local and limited to Node built-ins.
export async function checkRunningSnapshot(endpoint: string) {
  const { connect } = await import("node:net");
  const socket = connect(endpoint);
  socket.setTimeout(30_000, () => socket.destroy(new Error("CLI snapshot check timed out.")));
  let reply = "";
  try {
    socket.setEncoding("utf8");
    for await (const chunk of socket) {
      reply += chunk;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error("Cannot contact the running CLI snapshot owner. " + (code ?? String(error)));
  } finally {
    socket.destroy();
  }
  if (reply !== "OK") {
    throw new Error(reply || "The CLI snapshot owner returned no result.");
  }
}

type Channel = { requests: string; replies: string };

async function checkExecutorSnapshot({ requests, replies }: Channel) {
  const { randomUUID } = await import("node:crypto");
  const { existsSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { setTimeout: wait } = await import("node:timers/promises");
  const id = randomUUID();
  const request = join(requests, id);
  const reply = join(replies, id);
  const deadline = performance.now() + 30_000;
  if (!existsSync(replies)) {
    throw new Error("CLI snapshot owner is unavailable.");
  }
  writeFileSync(request, "", { flag: "wx" });
  try {
    while (!existsSync(reply)) {
      if (!existsSync(replies) || performance.now() >= deadline) {
        throw new Error("No response from the CLI snapshot owner.");
      }
      await wait(25);
    }
    const result = readFileSync(reply, "utf8");
    if (result !== "OK") {
      throw new Error(result || "Empty CLI snapshot response.");
    }
  } finally {
    rmSync(request, { force: true });
  }
}

async function preflight(endpoint: string | Channel) {
  try {
    if (typeof endpoint === "string") {
      await checkRunningSnapshot(endpoint);
    } else {
      await checkExecutorSnapshot(endpoint);
    }
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const message = reason + " Stop retrying this command. Ask the manager to check AI Taskboard and resume with a fresh CLI launch.";
    const error = { code: "CLI_UNAVAILABLE", message };
    console.log(JSON.stringify({ ok: false, error }));
    process.exit(1);
  }
}

export function executorPreload(endpoint: string | Channel) {
  // Use the functions already loaded by Electron. Never reopen the file
  // being checked to construct or execute a previously issued command.
  const source = [
    typeof endpoint === "string" ? checkRunningSnapshot.toString() : checkExecutorSnapshot.toString(),
    preflight.toString(),
    "await preflight(" + JSON.stringify(endpoint) + ");",
  ].join("\n");
  return "data:text/javascript;base64," + Buffer.from(source).toString("base64");
}
