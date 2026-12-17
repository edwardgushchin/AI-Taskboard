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

async function preflight(endpoint: string) {
  try {
    await checkRunningSnapshot(endpoint);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const error = { code: "CLI_UNAVAILABLE", message };
    console.log(JSON.stringify({ ok: false, error }));
    process.exit(1);
  }
}

export function executorPreload(endpoint: string) {
  // Use the functions already loaded by Electron. Never reopen the file
  // being checked to construct or execute a previously issued command.
  const source = [
    checkRunningSnapshot.toString(),
    preflight.toString(),
    "await preflight(" + JSON.stringify(endpoint) + ");",
  ].join("\n");
  return "data:text/javascript;base64," + Buffer.from(source).toString("base64");
}
