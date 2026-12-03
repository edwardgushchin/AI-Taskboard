import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

function patchTemplate(path, before, after) {
  const original = readFileSync(path, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const expected = before.replaceAll("\n", eol);
  const replacement = after.replaceAll("\n", eol);
  if (original.includes(replacement)) return;
  if (original.split(expected).length !== 2) {
    throw new Error("Review the electron-builder NSIS template: " + path);
  }
  writeFileSync(path, original.replace(expected, () => replacement));
}

if (process.platform === "win32") {
  const require = createRequire(import.meta.url);
  const builder = dirname(require.resolve("app-builder-lib/package.json"));
  const templates = join(builder, "templates", "nsis");
  const outPath = [
    "  SetOutPath $INSTDIR",
    "  ${LogSet} on",
  ].join("\n");
  const preInit = [
    "  !ifmacrodef preInit",
    "    !insertmacro preInit",
    "  !endif",
  ].join("\n");
  const late = [outPath, "", preInit].join("\n");
  // SetOutPath creates the directory supplied through /D=, even if preInit later quits.
  const early = ["  !define TASKBOARD_EARLY_PREINIT", preInit, "", outPath].join("\n");
  patchTemplate(join(templates, "installer.nsi"), late, early);

  const cacheCopy = '      !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}"';
  patchTemplate(join(templates, "include", "installer.nsh"), cacheCopy,
    ["      !ifndef TASKBOARD_FULL_INSTALLER_UPDATES", cacheCopy, "      !endif"].join("\n"));
}
