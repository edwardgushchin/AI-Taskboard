import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRuntimeRecord, runtimeTransaction, type RuntimeEntry } from "./board-runtime.ts";

async function windowsProcessStarts(pids: number[]) {
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `
    foreach ($id in @(${pids.join(",")})) {
      $process = $null
      try {
        $process = [Diagnostics.Process]::GetProcessById($id)
        $start = [DateTimeOffset]::new($process.StartTime).ToUnixTimeMilliseconds()
        Write-Output "$id $start"
      } catch {
        # An inaccessible process must keep its reservation.
      } finally {
        if ($process) {
          $process.Dispose()
        }
      }
    }`;
  const starts = new Map<number, number>();
  try {
    const { stdout } = await promisify(execFile)(shell, ["-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true, timeout: 5000 });
    for (const match of stdout.matchAll(/^(\d+) (\d+)$/gm)) {
      starts.set(Number(match[1]), Number(match[2]));
    }
  } catch {
    // A failed batch gives no evidence of PID reuse.
  }
  return starts;
}

// One batch per board worker, outside the registry lock. Ordinary snapshot reads never spawn a process.
export function runtimeProcessCheck(project: string, probe = windowsProcessStarts) {
  let nextCheck = 0;
  return async (entries: RuntimeEntry[], now = performance.now()) => {
    if (now < nextCheck) {
      return entries;
    }
    const pids = new Set<number>();
    for (const entry of entries) {
      if (isRuntimeRecord(entry) || entry.ownerReplaced || !Number.isSafeInteger(entry.startedAt)) {
        continue;
      }
      const pid = entry.kind === "provider" ? entry.pid : entry.owner;
      if (pid && Number.isSafeInteger(pid) && pid > 0) {
        pids.add(pid);
      }
    }
    if (!pids.size) {
      return entries;
    }
    nextCheck = Infinity;
    try {
      const starts = await probe([...pids]);
      nextCheck = now + (starts.size === pids.size ? 300_000 : 30_000);
      // Re-read after the asynchronous query. A replacement reservation may already own this PID.
      return runtimeTransaction(project, live => live, 0, starts);
    } catch (error) {
      nextCheck = now + 30_000;
      throw error;
    }
  };
}
