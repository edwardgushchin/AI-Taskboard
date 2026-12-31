import { createHash } from "node:crypto";
import { linkSync, lstatSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { allTaskArtifacts, artifactFiles, openSavedArtifact, readArtifactBytes, readReviewArtifact, reviewArtifactFiles, verifyArtifact } from "./artifacts.ts";
import { member, number, object, record, requireRevision, requireState, taskIdPattern, TaskboardError } from "./model.ts";
import type { Task } from "./model.ts";
import { directory, exists, removeFile, writeAtomic } from "./storage.ts";
import type { BoardStore } from "./storage.ts";

type Material = { source: string; sha256: string; file: string; gzip?: true };

function bytesOf(artifact: Material) {
  const { fd, gzip, sha256 } = openSavedArtifact(artifact, "text", 0);
  const data = readArtifactBytes(fd, gzip ? "text" : "binary", gzip);
  if (createHash("sha256").update(data).digest("hex") !== sha256) {
    throw new TaskboardError("ARTIFACT_CHANGED", "SHA-256 mismatch: " + artifact.source);
  }
  return data;
}

export function selectMaterials(store: BoardStore, task: Task, input: Record<string, unknown>) {
  requireState(task, ["review"]);
  requireRevision(task, input.revision, true);
  const repair = task.acceptanceRepair;
  const confirming = repair?.phase === "failed" && task.result?.retention?.needsConfirmation;
  if (exists(store.pendingPath(task.id)) || (repair && repair.phase !== "checking" && !confirming)) {
    throw new TaskboardError("PENDING_OPERATION", "Finish the pending acceptance first.");
  }
  if (!task.result || !Array.isArray(input.sources) || input.sources.length > 64 ||
      new Set(input.sources).size !== input.sources.length) {
    throw new TaskboardError("INVALID_INPUT", "Select up to 64 distinct sources from this submission.");
  }
  const calculation = input.calculation === undefined ? {} : object(input.calculation);
  if (Buffer.byteLength(JSON.stringify(calculation)) > 16384) {
    throw new TaskboardError("INVALID_INPUT", "Use up to 16 KiB of calculation metadata.");
  }
  const current = reviewArtifactFiles(store, task);
  const sizes = new Map<string, number>();
  const files = input.sources.map(source => {
    const artifact = current.find(entry => entry.source === source);
    if (!artifact || !originals(task).some(item => item.source === source && item.sha256 === artifact.sha256)) {
      throw new TaskboardError("ARTIFACT_NOT_FOUND", "Select an exact source from this submission.");
    }
    const bytes = bytesOf(artifact).length;
    sizes.set(artifact.sha256, bytes);
    return { source: artifact.source, sha256: artifact.sha256, bytes };
  });
  const retention = files.length ? {
    project: store.location.root, task: task.id, revision: task.revision,
    submitted: task.git?.submission?.sha ?? task.result.noChanges?.head ?? null,
    calculation, files, uniqueBytes: [...sizes.values()].reduce((sum, size) => sum + size, 0),
  } : undefined;
  const result = { ...task.result, retention };
  const acceptanceRepair = confirming ? { ...repair, phase: "checking" as const, reason: undefined } : repair;
  return store.save(record({ ...task, result, acceptanceRepair }, "retain-artifacts", input.actor === "user" ? "user" : "agent",
    "review", JSON.stringify(input.sources)));
}

function bucket(store: BoardStore, sha256: string, create = false) {
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new TaskboardError("CORRUPT_STORAGE", "Invalid retained SHA-256.");
  }
  directory(store.location.directory);
  const root = join(store.location.directory, "accepted-artifacts");
  directory(root, create);
  const path = join(root, sha256);
  directory(path, create);
  return path;
}

// Each card owns one directory entry. Unlinking it cannot invalidate other cards.
function publish(folder: string, id: string, sha256: string, data: Buffer) {
  const destination = join(folder, id);
  if (exists(destination)) {
    verifyArtifact(destination, sha256);
    return;
  }
  for (const other of readdirSync(folder)) {
    if (!taskIdPattern.test(other)) continue;
    const copy = join(folder, other);
    verifyArtifact(copy, sha256);
    try {
      linkSync(copy, destination);
    } catch (error) {
      if (!["EMLINK", "ENOTSUP", "EPERM", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      break;
    }
    verifyArtifact(destination, sha256);
    return;
  }
  writeAtomic(destination, data);
  verifyArtifact(destination, sha256);
}

export function preserveMaterials(store: BoardStore, task: Task) {
  const selected = task.result?.retention;
  if (!selected) return;
  if (selected.needsConfirmation || selected.task !== task.id ||
      selected.submitted !== (task.git?.submission?.sha ?? task.result?.noChanges?.head ?? null)) {
    throw new TaskboardError("ARTIFACT_CHANGED", "Select materials from the current submission.");
  }
  const current = reviewArtifactFiles(store, task);
  for (const entry of selected.files) {
    const artifact = current.find(item => item.source === entry.source && item.sha256 === entry.sha256);
    if (!artifact) {
      throw new TaskboardError("ARTIFACT_NOT_FOUND", "Missing review material: " + entry.source);
    }
    const data = bytesOf(artifact);
    if (data.length !== entry.bytes) {
      throw new TaskboardError("ARTIFACT_CHANGED", "Size mismatch: " + entry.source);
    }
    publish(bucket(store, entry.sha256, true), task.id, entry.sha256, data);
  }
}

export function reconcileMaterials(store: BoardStore, task: Task) {
  const kept = new Set(task.status === "done" ? task.result?.retention?.files.map(entry => entry.sha256) : []);
  for (const hash of kept) {
    verifyArtifact(join(bucket(store, hash), task.id), hash);
  }
  const root = join(store.location.directory, "accepted-artifacts");
  if (!exists(root)) return;
  for (const { sha256 } of artifactFiles(store, task.id)) {
    if (kept.has(sha256)) continue;
    directory(root);
    if (!exists(join(root, sha256))) continue;
    const folder = bucket(store, sha256);
    const file = join(folder, task.id);
    if (exists(file)) {
      verifyArtifact(file, sha256);
      removeFile(file);
    }
    if (!readdirSync(folder).length) rmdirSync(folder);
  }
}

function originals(task: Task) {
  return task.result?.reviewArtifacts ?? [...task.result?.artifactEvidence ?? [], ...task.result?.qaArtifacts ?? []];
}

export function acceptedMaterials(store: BoardStore, task: Task, remaining: Material[]) {
  if (task.status !== "done") return {};
  const retained = task.result?.retention;
  const materials = originals(task).map(({ source, sha256 }) => {
    const saved = retained?.files.find(file => file.source === source && file.sha256 === sha256);
    let available = false;
    try {
      const path = saved ? join(bucket(store, sha256), task.id) :
        remaining.find(file => file.source === source && file.sha256 === sha256)?.file;
      if (path) {
        directory(dirname(path));
        const stat = lstatSync(path);
        available = stat.isFile() && (!saved || saved.bytes === stat.size);
      }
    } catch {
      // Keep the provenance visible even if an old copy has disappeared.
    }
    return { source, sha256, bytes: saved?.bytes, retained: Boolean(saved), available };
  });
  return materials.length ? { materials } : {};
}

export function readMaterial(store: BoardStore, task: Task, input: Record<string, unknown>) {
  requireState(task, ["done"]);
  requireRevision(task, input.revision, true);
  const reference = originals(task).find(item => item.source === input.source && item.sha256 === input.sha256);
  if (!reference) throw new TaskboardError("ARTIFACT_NOT_FOUND", "Select a submitted source and SHA-256.");
  const { source, sha256 } = reference;
  const saved = task.result?.retention?.files.some(file => file.source === source && file.sha256 === sha256);
  const artifact = saved ? { source, sha256, file: join(bucket(store, sha256), task.id) } :
    allTaskArtifacts(store, task.id).find(file => file.source === source && file.sha256 === sha256);
  if (!artifact) throw new TaskboardError("ARTIFACT_NOT_FOUND", "Original unavailable: " + source);
  const format = member(input.format ?? "text", ["text", "png", "base64"], "format");
  const offset = input.offset === undefined ? 0 : number(input.offset, "offset", 0);
  if (format !== "text" && offset !== 0) {
    throw new TaskboardError("INVALID_INPUT", "Use an offset only for text.");
  }
  if (format === "base64") {
    return { source, sha256, base64: bytesOf(artifact).toString("base64") };
  }
  return readReviewArtifact(openSavedArtifact(artifact, format, offset));
}
