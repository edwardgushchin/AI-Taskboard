import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { planAccountQuota } from "../src/desktop/codex-quota-plan.ts";

test("Windows Store update restores Codex polling without replacing custom paths or resetting usage", {
  skip: process.platform !== "win32",
}, async t => {
  const profile = fs.mkdtempSync(join(tmpdir(), "codex-update-"));
  t.after(() => {
    fs.rmSync(profile, { recursive: true, force: true });
    assert.equal(fs.existsSync(profile), false);
  });
  const file = join(profile, "codex.json");
  const settings = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const root = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_";
  const previous = root + "26.1209.2770.0_x64__2p2nqsd0c76g0";
  const next = root + "26.1209.5187.0_x64__2p2nqsd0c76g0";
  const exe = (path: string) => join(path, "app", "resources", "codex.exe");
  const installed = new Set([exe(previous)]);
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (path: string, options: fs.StatSyncOptions) => {
    if (typeof path === "string" && path.startsWith(root)) {
      return stat(installed.has(path) ? process.execPath : join(profile, "missing"));
    }
    return stat(path, options);
  });

  let locations: string[] = [];
  let queries = 0;
  let compatible = false;
  const probes: string[] = [];
  const original = childProcess.execFile;
  const run = async (path: string, args: string[]) => {
    if (path.endsWith("\\powershell.exe")) {
      queries++;
      return { stdout: locations.join("\r\n") };
    }
    probes.push(path);
    if (path === exe(next) && !compatible && args[0] === "app-server") {
      throw new Error("App Server unavailable");
    }
    return { stdout: "codex-cli 0.177.4" };
  };
  // codex.ts captures promisify(execFile) at module load.
  Object.assign(childProcess, { execFile: Object.assign(() => {}, { [promisify.custom]: run }) });
  const spawn = childProcess.spawn;
  const resetsAt = Math.floor(Date.now() / 1000) + 4 * 86400;
  const launched: string[] = [];
  let active = 0;
  t.mock.method(childProcess, "spawn", (path: string, args: string[], options: SpawnOptions) => {
    launched.push(path);
    const primary = { usedPercent: path === exe(previous) ? 15 : 17, windowDurationMins: 10080, resetsAt };
    const replies = {
      "account/read": { account: { type: "chatgpt", email: "test@example.invalid" } },
      "account/rateLimits/read": { rateLimits: { primary } },
    };
    const server = `
      const replies = ${JSON.stringify(replies)};
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method } = JSON.parse(line);
        if (id !== undefined) {
          console.log(JSON.stringify({ id, result: replies[method] ?? {} }));
        }
      });
    `;
    const child = spawn(process.execPath, ["-e", server], options);
    active++;
    child.once("close", () => {
      active--;
    });
    return child;
  });
  t.after(() => {
    childProcess.execFile = original;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  const { configuredCodex, setCodexExecutable } = await import("../src/desktop/codex.ts");
  const { confirmedQuota, providerLimitSource, readCodexLimits } = await import("../src/desktop/provider-limits.ts");

  const initial = { executable: exe(previous), windowsSandbox: "elevated", authMode: "profile" };
  fs.writeFileSync(file, JSON.stringify(initial));
  const before = await readCodexLimits(profile);
  assert.ok(before?.resetObservationAccount);
  const schedule = { time: "09:00", changedAt: 0 };
  const plan = planAccountQuota(before, {}, Date.now(), schedule)!;
  installed.clear();
  let clock = 0;
  const poll = providerLimitSource(() => readCodexLimits(profile), () => clock);
  const [missing] = await poll();
  assert.equal(missing.state, "error");
  assert.equal(missing.packageUnavailable, true);
  assert.equal(confirmedQuota(missing), undefined);
  assert.equal(queries, 1);

  locations = [
    next.replace("2p2nqsd0c76g0", "otherpublisher"),
    next.replace("x64", "arm64"),
    next.replace("5187", "999"),
    next.replace("5187", "5187x"),
  ];
  for (const location of locations) {
    installed.add(exe(location));
  }
  clock += 5000;
  await poll();
  assert.deepEqual(probes, [exe(previous), exe(previous)]);
  locations.push(next);
  installed.add(exe(next));
  clock += 5000;
  assert.equal((await poll())[0].state, "error");
  assert.deepEqual(settings(), initial);
  assert.deepEqual(launched, [exe(previous)]);

  compatible = true;
  clock += 5000;
  const [fresh] = await poll();
  assert.equal(confirmedQuota(fresh), "available");
  assert.equal(fresh.windows[0].remaining, 83);
  assert.deepEqual(settings(), { ...initial, executable: exe(next) });
  const resumed = planAccountQuota(fresh, plan.accounts, Date.now(), schedule)!;
  const day = resumed.accounts[before.resetObservationAccount];
  assert.equal(day.openingBalance, 85);
  assert.equal(day.lowestBalance, 83);
  assert.equal((await configuredCodex(profile))?.path, exe(next));
  assert.deepEqual(launched, [exe(previous), exe(next)]);
  assert.equal(active, 0);

  const custom = join(profile, "custom.exe");
  fs.writeFileSync(custom, "");
  setCodexExecutable(profile, custom);
  fs.unlinkSync(custom);
  assert.equal(await readCodexLimits(profile), undefined);
  assert.equal(settings().executable, custom);
  assert.equal(queries, 4);
});
