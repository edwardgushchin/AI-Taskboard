import { linkSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { codexThreadPattern, member, taskIdPattern, TaskboardError, text, type Task } from "../cli/model.ts";
import { directory, exists, readBinary, readJson, removeFile, sha256, withLock, withRuntimeLock, type BoardLocation } from "../cli/storage.ts";
import { isRuntimeRecord, runtimeEntries } from "./board-runtime.ts";
import { stageRunWriterPath } from "./stage-run-history.ts";

export function stageScratch(name: string) {
  const match = /^\.([0-9a-f-]{36})\.json(\.gz)?\.([0-9a-f-]{36})\.tmp$/i.exec(name);
  if (match && codexThreadPattern.test(match[1]) && codexThreadPattern.test(match[3])) {
    return { session: match[1], compressed: Boolean(match[2]) };
  }
}

export function writerFinished(project: string, path: string, id: string) {
  if (exists(path + ".pending")) return false;
  const marker = stageRunWriterPath(path);
  if (exists(marker)) {
    const pid = readJson(marker);
    if (pid === "closed") return true;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 0x7fff_ffff) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  if (!exists(join(project, ".tasks", "runtime.json"))) return true;
  // Older journals lack a writer marker. A surviving provider or an uncertain turn can still own them.
  return !runtimeEntries(project).some(entry =>
    (!isRuntimeRecord(entry) && entry.owner !== process.pid) ||
    (entry.kind === "queue" && entry.task === id && entry.confirmPreviousTurn && !entry.stoppedTurn));
}

export function stageJournalMatches(data: Buffer, session: string, allowMissingSession = false) {
  let items: unknown;
  try { items = JSON.parse(data.toString("utf8")); }
  catch { return false; }
  return Array.isArray(items) && items.length > 0 && items.every(item =>
    item && (item.stageSessionId === session || (allowMissingSession && item.stageSessionId === undefined)) &&
    typeof item.id === "string" && item.id.length > 0 &&
    ["type", "title", "text", "status"].every(key => typeof item[key] === "string") &&
    (item.threadId === undefined || typeof item.threadId === "string") &&
    (item.providerTurnId === undefined || typeof item.providerTurnId === "string") &&
    (item.at === undefined || typeof item.at === "string") &&
    (item.phase === undefined || item.phase === "commentary" || item.phase === "final_answer") &&
    (item.stageChild === undefined || item.stageChild === true) &&
    (item.inputImages === undefined || (Array.isArray(item.inputImages) && item.inputImages.every(
      (image: { url?: unknown; path?: unknown } | null) => image && (typeof image.url === "string" || typeof image.path === "string")))));
}

export function recoverStageJournal(location: BoardLocation, task: Task, input: Record<string, unknown>) {
  const { id } = task;
  const file = text(input.file, "file", true);
  const scratch = stageScratch(file);
  if (!scratch || !taskIdPattern.test(id)) throw new TaskboardError("INVALID_INPUT", "Expected a stage journal temporary filename and a task ID.");
  const phase = member(input.phase, ["work", "review"], "phase");
  const { directory: board, root: project } = location;
  const root = join(board, "stage-run-history");
  directory(board);
  directory(root);
  // The CLI holds the board lock for the card binding. Compaction, agent reservations and
  // backup cannot publish or claim a new run between this check and the exclusive link.
  return withLock(root, () => withRuntimeLock(board, () => {
    const folder = join(root, id, phase);
    directory(join(root, id));
    directory(folder);
    const source = join(folder, scratch.session + ".json");
    if (exists(source) || exists(source + ".gz")) throw new TaskboardError("TARGET_CHANGED", "A published journal already exists.");
    if (!writerFinished(project, source, id) || runtimeEntries(project).some(entry =>
      entry.kind === "slot" && (entry.task === id || entry.task === "review:" + id))) {
      throw new TaskboardError("BOARD_BUSY", "The journal may still have a writer.");
    }
    if (readdirSync(folder).some(other => other !== file && stageScratch(other)?.session.toLowerCase() === scratch.session.toLowerCase())) {
      throw new TaskboardError("TARGET_CHANGED", "Multiple interrupted copies exist for this session.");
    }
    if (!task.history.some(event =>
      (event.expertStageRun?.phase === phase && event.expertStageRun.sessionId === scratch.session) ||
      (event.expertSkillProof?.phase === phase && event.expertSkillProof.sessionId === scratch.session))) {
      throw new TaskboardError("INVALID_INPUT", "The card does not identify this session in the selected phase.");
    }
    const candidate = join(folder, file);
    const bytes = readBinary(candidate);
    const digest = sha256(bytes);
    if (!stageJournalMatches(scratch.compressed ? gunzipSync(bytes) : bytes, scratch.session)) {
      throw new TaskboardError("CORRUPT_STORAGE", "Journal events do not match the selected session.");
    }
    const target = source + (scratch.compressed ? ".gz" : "");
    const result = { file, target, sha256: digest, bytes: bytes.length };
    if (input.apply !== true) return { ...result, restored: false };
    if (input.sha256 !== digest) throw new TaskboardError("TARGET_CHANGED", "Inspect the current journal before restoring it.");
    linkSync(candidate, target);
    // If interrupted after publication, the next comparison can remove the proven duplicate.
    try {
      removeFile(candidate);
      return { ...result, restored: true };
    } catch (error) {
      return { ...result, restored: true, retainedFile: file, cleanupError: (error as Error).message };
    }
  }, 0), 0);
}
