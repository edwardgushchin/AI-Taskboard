const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { join } = require("node:path");
const fs = require("original-fs");

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  assert.equal(process.type, "browser");
  const { inventory, node, roots } = JSON.parse(process.env.TASKBOARD_ASAR_TEST);
  const { createExecutorTemp, recoverExecutorTempsOnStartup } = await import("../../src/desktop/executor-temp.ts");
  await recoverExecutorTempsOnStartup(inventory, roots);

  const temp = await createExecutorTemp(roots[0]);
  const child = await temp.start(node, ["-e", "process.exit(0)"], roots[0], process.env);
  child.stdout.resume();
  child.stderr.resume();
  assert.equal((await once(child, "close"))[0], 0);
  const resources = join(temp.path, "win-unpacked", "resources");
  fs.mkdirSync(resources, { recursive: true });
  fs.copyFileSync(join(process.resourcesPath, "default_app.asar"), join(resources, "app.asar"));
  await temp.cleanup();
  for (const suffix of ["", ".owner", ".stop"]) {
    assert.equal(fs.existsSync(temp.path + suffix), false);
  }
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
