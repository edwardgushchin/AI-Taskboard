import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";

// In single-process mode an orphan can still report its own exit.
if (String(process.ppid) === process.env.TEST_RUN_OWNER) {
  const root = tmpdir();
  process.on("exit", code => {
    appendFileSync(root + ".log", "\nexit=" + code + "\n");
  });
}
