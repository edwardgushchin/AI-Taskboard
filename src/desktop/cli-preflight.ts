import { connect } from "node:net";

// Keep this preload independent of all CLI modules. Node runs it before
// resolving the entry point, even when the launch array was issued hours ago.
export async function checkRunningSnapshot(endpoint: string) {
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

const endpoint = new URL(import.meta.url).searchParams.get("snapshot");
if (endpoint) {
  try {
    await checkRunningSnapshot(endpoint);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const error = { code: "CLI_UNAVAILABLE", message };
    console.log(JSON.stringify({ ok: false, error }));
    process.exit(1);
  }
}
