import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";

export function stopChildProcess(child: ChildProcess) {
  let stopping: Promise<void> | undefined;
  const running = () => child.pid && child.exitCode === null && child.signalCode === null;
  return () => stopping ??= new Promise<void>(resolve => {
    if (!running()) {
      resolve();
      return;
    }
    const finish = () => {
      if (running()) child.kill();
      resolve();
    };
    if (process.platform !== "win32") {
      finish();
      return;
    }
    // Resolve descendants before ending the parent and losing its process tree.
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }, finish);
  });
}
