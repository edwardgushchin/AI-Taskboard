import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const main = readFileSync(new URL("../src/desktop/main.ts", import.meta.url), "utf8");
const start = main.indexOf('if (command === "approve"');
const branch = main.slice(start, main.indexOf('if (command === "accept"', start));
const busy = { ok: false, error: { code: "BOARD_BUSY" } };

test("one approval waits through contention on the clicked board and revision", async () => {
  for (const end of [{ ok: true }, { ok: false, error: { code: "REVISION_CONFLICT" } },
    { ok: false, error: { code: "IO_ERROR" } }]) {
    const state = { project: "original", window: { isDestroyed: () => false } };
    const delays: number[] = [];
    let calls = 0;
    const result = await runInNewContext(`(async () => { ${branch} })()`, {
      command: "approve", args: ["approve"], id: "T-0001", input: { revision: 4 }, state,
      projectClosing: () => false,
      wait(ms: number) { delays.push(ms); state.project = "other"; },
      callCli(project: string, args: string[], input: { revision: number }) {
        assert.equal(project, "original");
        assert.equal(args.join(" "), "approve T-0001");
        assert.equal(input.revision, 4);
        return ++calls <= 6 ? busy : end;
      },
    });
    assert.equal(result, end);
    assert.equal(calls, 7);
    assert.deepEqual(delays, [150, 300, 600, 1200, 2000, 2000]);
  }
});

test("closing the project during backoff releases the pending approval", async () => {
  let calls = 0;
  for (let cycle = 0; cycle < 10; cycle++) {
    const reply = await runInNewContext(`(async () => { ${branch} })()`, {
      command: "approve", args: ["approve"], id: "T-0001", input: { revision: 4 },
      state: { project: "original" }, projectClosing: () => true, wait: async () => {},
      callCli() { calls++; return busy; },
    });
    assert.equal(reply, busy);
  }
  assert.equal(calls, 10);
});

test("double click sends one approval and releases the button after completion", async () => {
  const renderer = readFileSync(new URL("../src/desktop/renderer.js", import.meta.url), "utf8");
  const from = renderer.indexOf("const approve = button(");
  const code = renderer.slice(from, renderer.indexOf("actions.append(approve)", from));
  let calls = 0;
  const button = runInNewContext(code + "\napprove", {
    button: (_label: unknown, click: () => Promise<void>) => ({ click, disabled: false }),
    act: async (action: string) => { assert.equal(action, "approve"); calls++; },
  });
  await Promise.all([button.click(), button.click()]);
  assert.equal(calls, 1);
  assert.equal(button.disabled, false);
});
