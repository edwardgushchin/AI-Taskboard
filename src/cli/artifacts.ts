import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, writeFileSync, writeSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { maxAttachmentBytes, member, number, object, TaskboardError, strings, taskIdPattern } from "./model.ts";
import type { ArtifactKind, Task } from "./model.ts";
import { directory, exists, readJson, removeFile, writeJson } from "./storage.ts";
import type { BoardStore } from "./storage.ts";

interface TaskArtifact {
  source: string;
  sha256: string;
  reviewOnly?: true;
  gzip?: true;
}

const maxArtifactEntries = 64;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
type ArtifactArea = "artifacts" | "saved-artifacts";

export interface ArtifactBudget {
  remainingBytes: number;
  additionalBytes: number;
  packed: string[];
  attachmentBytes?: number;
}

function checkArtifactBudget(bytes: number, entries: number, budget?: ArtifactBudget, maxBytes = maxAttachmentBytes): void {
  if (bytes > maxBytes || entries > maxArtifactEntries) {
    const limit = entries > maxArtifactEntries ? "entries" : "bytes";
    const message = limit === "entries"
      ? "Select up to 64 artifact entries per submission or cleanup, including check reports."
      : "Stored artifacts exceed the available space for this task.";
    throw new TaskboardError("ARTIFACT_LIMIT", message, {
      ...budget, limit, bytes, entries, maxBytes, maxEntries: maxArtifactEntries,
    });
  }
}

function artifactFolder(store: BoardStore, id: string, create = false, area: ArtifactArea = "artifacts"): string {
  if (!taskIdPattern.test(id)) throw new TaskboardError("INVALID_INPUT", "Use an exact task ID.");
  directory(store.location.directory);
  const root = join(store.location.directory, area);
  if (create || exists(root)) directory(root, create);
  const folder = join(root, id);
  if (create || exists(folder)) directory(folder, create);
  return folder;
}

function artifactPath(folder: string, sha256: string, name: string, gzip?: boolean) {
  return gzip ? join(folder, sha256 + ".gz", name + ".gz") : join(folder, sha256, name);
}

function artifactManifest(store: BoardStore, id: string, area?: ArtifactArea) {
  const folder = artifactFolder(store, id, false, area);
  const manifest = join(folder, "manifest.json");
  if (!exists(manifest)) return [];
  const entries = readJson(manifest);
  if (!Array.isArray(entries)) throw new TaskboardError("CORRUPT_STORAGE", "Invalid artifact manifest.");
  return entries.map(entry => {
    const { source, sha256, reviewOnly, gzip } = object(entry);
    if (typeof source !== "string" || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new TaskboardError("CORRUPT_STORAGE", "Invalid artifact manifest entry.");
    }
    const parts = pathParts(source);
    const artifact: TaskArtifact = { source, sha256 };
    if (reviewOnly === true) artifact.reviewOnly = true;
    if (gzip === true) artifact.gzip = true;
    return { ...artifact, file: artifactPath(folder, sha256, parts.at(-1)!, artifact.gzip) };
  });
}

export function artifactFiles(store: BoardStore, id: string, area?: ArtifactArea) {
  return artifactManifest(store, id, area).map(({ reviewOnly, ...artifact }) => artifact);
}

export function allTaskArtifacts(store: BoardStore, id: string) {
  return [...artifactFiles(store, id), ...artifactFiles(store, id, "saved-artifacts")];
}

export type ReviewArtifactTask = Pick<Task, "id" | "result"> & Partial<Pick<Task, "history">> & {
  legacyMultipleSubmissions?: boolean;
};

export function hasMultipleReviewSubmissions(task: Pick<Task, "history">) {
  const submitted = (event: Task["history"][number]) => event.action === "submit" && event.to === "review";
  return task.history.findIndex(submitted) !== task.history.findLastIndex(submitted);
}

export function reviewArtifactFiles(store: BoardStore, task: ReviewArtifactTask) {
  const files = artifactFiles(store, task.id);
  const result = task.result;
  const current = new Map((result?.reviewArtifacts ?? [
    ...(result?.artifactEvidence ?? []),
    ...(result?.qaArtifacts ?? []),
  ]).map(({ source, sha256 }) => [source, sha256]));
  if (result?.reviewArtifacts || (task.legacyMultipleSubmissions ??
      (task.history && hasMultipleReviewSubmissions({ history: task.history })))) {
    return files.filter(({ source, sha256 }) => current.get(source) === sha256);
  }
  // For a single legacy submission, a unique manifest entry can still be read.
  const counts = new Map<string, number>();
  for (const { source } of files) counts.set(source, (counts.get(source) ?? 0) + 1);
  return files.filter(({ source, sha256 }) => current.has(source) ? current.get(source) === sha256 : counts.get(source) === 1);
}

export function taskArtifactFolders(store: BoardStore): string[] {
  const root = join(store.location.directory, "artifacts");
  if (!exists(root)) return [];
  directory(root);
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && taskIdPattern.test(entry.name)).map(entry => entry.name);
}

export function discardTaskArtifacts(store: BoardStore, id: string): void {
  const folder = artifactFolder(store, id);
  if (!exists(folder) || !readdirSync(dirname(folder)).includes(id)) return;
  const manifest = join(folder, "manifest.json");
  if (!exists(manifest)) return;
  if (lstatSync(manifest).nlink !== 1) return;
  const entries = artifactManifest(store, id);
  const retained = entries.filter(entry => !entry.reviewOnly);
  if (retained.length === entries.length) return;
  const retainedFiles = new Set(retained.map(({ file }) => artifactFileIdentity(file)));
  const buckets = new Set<string>();
  for (const { file, sha256, reviewOnly, gzip } of entries) {
    if (!reviewOnly) continue;
    const bucket = dirname(file);
    if (!exists(bucket)) continue;
    const entry = lstatSync(bucket);
    if (!entry.isDirectory()) continue;
    buckets.add(bucket);
    const identity = artifactFileIdentity(file);
    if (identity !== undefined && retainedFiles.has(identity)) continue;
    removeMatchingFile(file, sha256, () => {
      artifactFolder(store, id);
      directory(bucket);
    }, gzip);
  }
  for (const bucket of buckets) removeEmptyDirectory(bucket);
  if (retained.length) {
    writeJson(manifest, retained.map(({ file, ...artifact }) => artifact));
  } else {
    removeFile(manifest);
    removeEmptyDirectory(folder);
  }
}

function artifactFileIdentity(file: string): string | undefined {
  if (!lstatSync(dirname(file), { throwIfNoEntry: false })?.isDirectory()) return;
  const entry = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!entry?.isFile()) return;
  return entry.ino ? entry.dev + ":" + entry.ino : realpathSync.native(file);
}

function removeEmptyDirectory(path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  try { rmdirSync(path); }
  catch (error) {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

export function openReviewArtifact(store: BoardStore, task: Task, input: Record<string, unknown>) {
  const artifact = reviewArtifactFiles(store, task).find(entry => entry.source === input.source && entry.sha256 === input.sha256);
  if (!artifact) throw new TaskboardError("ARTIFACT_NOT_FOUND", "Select the source and SHA-256 from this submission's saved materials.");
  const offset = input.offset === undefined ? 0 : number(input.offset, "offset", 0);
  const format = member(input.format ?? "text", ["text", "png"], "artifact format");
  if (format === "png" && offset !== 0) throw new TaskboardError("INVALID_INPUT", "Read the PNG without an offset.");
  return openSavedArtifact(artifact, format, offset);
}

export function openSavedArtifact(artifact: ReturnType<typeof artifactFiles>[number], format: ArtifactKind, offset: number) {
  directory(dirname(artifact.file));
  if (!lstatSync(artifact.file, { throwIfNoEntry: false })?.isFile()) {
    throw new TaskboardError("ARTIFACT_NOT_FOUND", "The saved material is unavailable.");
  }
  const fd = openSync(artifact.file, readFlags);
  return { fd, offset, gzip: artifact.gzip, source: artifact.source, sha256: artifact.sha256, format };
}

export function readSavedPng(store: BoardStore, path: string) {
  const comparable = (value: string) => sep === "\\" ? value.replaceAll("\\", "/").toLowerCase() : value;
  const candidate = comparable(path);
  const match = /(?:^|\/)\.tasks\/(artifacts|saved-artifacts)\/(T-\d{4,})\/[a-f0-9]{64}\/[^/]+\.png$/i.exec(candidate);
  if (!match) return null;
  const area = match[1].toLowerCase() === "saved-artifacts" ? "saved-artifacts" : "artifacts";
  const artifact = artifactFiles(store, match[2].toUpperCase(), area).find(({ file }) =>
    candidate === comparable(file) || candidate === comparable(relative(store.location.root, file)));
  if (!artifact) return null;
  const result = readReviewArtifact(openSavedArtifact(artifact, "png", 0));
  return "pngBase64" in result ? { name: basename(artifact.file), base64: result.pngBase64 } : null;
}

export function readArtifactBytes(fd: number, kind: ArtifactKind | "binary", gzip?: boolean) {
  const limit = kind === "binary" ? maxAttachmentBytes : 1024 * 1024 * (kind === "png" ? 4 : 1);
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile() || entry.size > limit) {
      throw new TaskboardError("ARTIFACT_LIMIT", kind === "png" ? "Choose a PNG no larger than 4 MiB." :
        "Choose a text report or excerpt no larger than 1 MiB.");
    }
    const buffer = Buffer.allocUnsafe(entry.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size !== entry.size) {
      throw new TaskboardError("ARTIFACT_CHANGED", "The file changed size while reading.");
    }
    const bytes = buffer.subarray(0, size);
    if (!gzip) return bytes;
    try {
      return gunzipSync(bytes, { maxOutputLength: limit });
    } catch {
      throw new TaskboardError("ARTIFACT_CHANGED", "Invalid or oversized compressed artifact.");
    }
  } finally {
    closeSync(fd);
  }
}

function artifactText(bytes: Buffer) {
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (content.includes("\0")) throw new Error("NUL in text");
    return content;
  } catch {
    throw new TaskboardError("ARTIFACT_NOT_TEXT", "Choose a UTF-8 text file.");
  }
}

function pngDimensions(bytes: Buffer) {
  if (bytes.length >= 45 && bytes.subarray(0, 16).equals(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")) &&
      bytes.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))) {
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0 && width * height <= 16_000_000) return { width, height };
  }
  throw new TaskboardError("ARTIFACT_NOT_PNG", "Choose a PNG screenshot up to 16 megapixels.");
}

function validateReviewArtifact({ fd, source, sha256, format, gzip }: ReturnType<typeof openSavedArtifact>) {
  const bytes = readArtifactBytes(fd, format, gzip);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new TaskboardError("ARTIFACT_CHANGED", "The saved material does not match the reviewed SHA-256.");
  }
  if (format === "png") return { format, bytes, ...pngDimensions(bytes) } as const;
  return { format, content: artifactText(bytes) } as const;
}

export function readSavedText(artifact: ReturnType<typeof reviewArtifactFiles>[number]) {
  const result = validateReviewArtifact(openSavedArtifact(artifact, "text", 0));
  if (result.format !== "text") {
    throw new Error("Expected a text report");
  }
  return result.content;
}

export function canReadReviewArtifact(artifact: ReturnType<typeof reviewArtifactFiles>[number], format: ArtifactKind) {
  try {
    validateReviewArtifact(openSavedArtifact(artifact, format, 0));
    return true;
  } catch (error) {
    if (error instanceof TaskboardError || error instanceof Error && "code" in error) return false;
    throw error;
  }
}

export function readReviewArtifact(opened: ReturnType<typeof openReviewArtifact>) {
  const { offset, source, sha256 } = opened;
  const artifact = validateReviewArtifact(opened);
  if (artifact.format === "png") {
    const { width, height, bytes } = artifact;
    return { source, sha256, width, height, pngBase64: bytes.toString("base64") };
  }
  return artifactTextPage(source, sha256, artifact.content, offset);
}

export function artifactTextPage(source: string, sha256: string, content: string, offset: number) {
  if (offset > content.length || /[\uDC00-\uDFFF]/.test(content.charAt(offset))) {
    throw new TaskboardError("INVALID_INPUT", "Use the nextOffset returned for this artifact.");
  }
  let end = offset + 16_000;
  if (/[\uDC00-\uDFFF]/.test(content.charAt(end))) end--;
  return { source, sha256, text: content.slice(offset, end),
    ...(end < content.length ? { nextOffset: end } : {}) };
}

function pathParts(value: string): string[] {
  const parts = value.replace(/[\\/]$/, "").split(/[\\/]/);
  if (isAbsolute(value) || win32.isAbsolute(value) || parts.some(part =>
    !part || part === "." || part === ".." || /[\x00-\x1f:]/.test(part) ||
    (process.platform === "win32" && (/[. ]$|[<>"|?*]/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))) ||
    parts.some((part, index) => /^\.git$/i.test(part) ||
      (/^\.tasks$/i.test(part) && (index !== 0 || parts[1] !== "qa")))) {
    throw new TaskboardError("INVALID_ARTIFACT_PATH", "Use a file or directory path relative to the task worktree.", { path: value });
  }
  return parts;
}

export function artifactSource(value: string) {
  return pathParts(value).join("/");
}

export function isQaArtifact(source: string): boolean {
  return source.startsWith(".tasks/qa/");
}

export function submittedQaSources(task: Task) {
  return new Map(task.result?.qaArtifacts?.filter(({ source, reused }) => !reused && isQaArtifact(source))
    .map(({ source, sha256 }) => [source, sha256]));
}

function sourcePath(root: string, parts: string[], allowMissing = false) {
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    if (allowMissing && !exists(path)) return;
    directory(path);
  }
  path = join(path, parts.at(-1)!);
  const entry = lstatSync(path, { throwIfNoEntry: !allowMissing });
  if (!entry) return;
  if (!entry.isFile() && !entry.isDirectory()) {
    throw new TaskboardError("INVALID_ARTIFACT_PATH", "Select regular files and directories without links.", { path });
  }
  return { path, entry };
}

export function submissionArtifactHash(root: string, source: string) {
  const file = sourcePath(root, pathParts(source), true);
  if (!file?.entry.isFile() || file.entry.nlink !== 1 || file.entry.size > maxAttachmentBytes) {
    throw new TaskboardError("INVALID_ARTIFACT_PATH", "Expected a regular submission file.", { source });
  }
  return checksum(file.path, undefined, file.entry.size);
}

export function inspectRequiredArtifact(root: string, source: string, kind: ArtifactKind) {
  const file = sourcePath(root, pathParts(source), true);
  if (!file?.entry.isFile()) {
    throw new TaskboardError("ARTIFACT_NOT_FOUND", "Capture the required artifact before preview and submission.", { source });
  }
  const bytes = readArtifactBytes(openSync(file.path, "r"), kind);
  if (kind === "png") pngDimensions(bytes);
  else if (!artifactText(bytes).trim()) throw new TaskboardError("ARTIFACT_NOT_TEXT", "Include a non-empty check report.", { source });
  return createHash("sha256").update(bytes).digest("hex");
}

export function artifactSourceExists(root: string, source: string): boolean {
  return sourcePath(root, pathParts(source), true) !== undefined;
}

export function matchesSavedSource(root: string, { source, sha256 }: TaskArtifact): boolean {
  const original = sourcePath(root, pathParts(source), true);
  return Boolean(original?.entry.isFile() && original.entry.nlink === 1 && original.entry.size <= maxAttachmentBytes &&
    checksum(original.path, undefined, original.entry.size) === sha256);
}

function checksum(path: string, copy?: number, expectedBytes?: number): string {
  const fd = openSync(path, readFlags);
  try {
    if (!fstatSync(fd).isFile()) throw new TaskboardError("INVALID_ARTIFACT_PATH", "Expected a regular file.", { path });
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let bytes: number;
    let total = 0;
    while ((bytes = readSync(fd, buffer)) > 0) {
      total += bytes;
      if (expectedBytes !== undefined && total > expectedBytes) {
        throw new TaskboardError("ARTIFACT_CHANGED", "The artifact grew while reading.", { path });
      }
      hash.update(buffer.subarray(0, bytes));
      if (copy !== undefined) {
        for (let offset = 0; offset < bytes;) offset += writeSync(copy, buffer, offset, bytes - offset);
      }
    }
    if (expectedBytes !== undefined && total !== expectedBytes) {
      throw new TaskboardError("ARTIFACT_CHANGED", "The artifact changed size while reading.", { path });
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function storedArtifacts(files: { file: string }[]) {
  const stored = new Map<string, number>();
  let total = 0;
  for (const { file } of files) {
    if (stored.has(file) || !exists(file)) continue;
    directory(dirname(file));
    const entry = lstatSync(file);
    if (!entry.isFile()) throw new TaskboardError("INVALID_STORAGE_PATH", "Expected a regular artifact file.", { path: file });
    stored.set(file, entry.size);
    total += entry.size;
  }
  return { stored, total };
}

function unusedAttachmentBytes(task: Task) {
  return maxAttachmentBytes - task.attachments.reduce((sum, item) => sum + (item.link ? 0 : item.bytes), 0);
}

export function availableAttachmentBytes(store: BoardStore, task: Task) {
  const { total } = storedArtifacts(allTaskArtifacts(store, task.id));
  return unusedAttachmentBytes(task) - Math.max(0, total - maxAttachmentBytes);
}

export function saveArtifacts(store: BoardStore, id: string, root: string, input: unknown, allowMissing = false,
  options: {
    resubmission?: Task;
    pinned?: ReadonlyMap<string, string>;
    area?: ArtifactArea;
    reports?: ReadonlyMap<string, Buffer>;
    reserved?: number;
    preview?: ArtifactBudget;
  } = {}) {
  const { pinned, area = "artifacts", reports, reserved = 0 } = options;
  const selected = strings(input, "artifacts");
  const paths = new Map<string, { path: string; bytes: number; report?: Buffer }>();
  for (const [source, report] of reports ?? []) {
    paths.set(source, { path: source, bytes: report.length, report });
  }
  checkArtifactBudget(0, paths.size + reserved);
  for (const value of selected) {
    const parts = pathParts(value);
    const source = parts.join("/");
    if (reports?.has(source)) {
      throw new TaskboardError("INVALID_ARTIFACT_PATH", "This path belongs to a check report.", { source });
    }
    const original = sourcePath(root, parts, allowMissing || pinned?.has(source));
    if (!original) {
      if (pinned?.has(source)) throw new TaskboardError("ARTIFACT_NOT_FOUND", "Capture the required artifact before submitting.", { source });
      continue;
    }
    const { path, entry } = original;
    if (entry.isDirectory()) {
      throw new TaskboardError("ARTIFACT_DIRECTORY", "Select individual files needed for review.", { path: source });
    }
    paths.set(source, { path, bytes: entry.size });
    checkArtifactBudget(entry.size, paths.size + reserved);
  }
  if (!paths.size && !options.preview) return [];
  const existing = artifactManifest(store, id, area);
  const other = artifactFiles(store, id, area === "artifacts" ? "saved-artifacts" : "artifacts");
  const folder = artifactFolder(store, id, false, area);
  const entries = new Map<string, TaskArtifact>();
  for (const { file, ...entry } of existing) {
    entries.set(entry.source + "\0" + entry.sha256, entry);
  }
  const { stored, total: usedBytes } = storedArtifacts([...existing, ...other]);
  let total = usedBytes;
  const planned = [];
  const fresh = new Set<string>();
  for (const [source, { path, bytes, report }] of paths) {
    if (!reports?.has(source) && !sourcePath(root, pathParts(source))?.entry.isFile()) {
      throw new TaskboardError("ARTIFACT_CHANGED", "The selected file changed before copying.", { path });
    }
    const sha256 = report ? createHash("sha256").update(report).digest("hex") : checksum(path, undefined, bytes);
    if (pinned?.has(source) && pinned.get(source) !== sha256) {
      throw new TaskboardError("ARTIFACT_CHANGED", "The required artifact changed after preview.", { source });
    }
    const key = source + "\0" + sha256;
    const raw = artifactPath(folder, sha256, basename(source));
    const compressed = artifactPath(folder, sha256, basename(source), true);
    const gzip = entries.get(key)?.gzip ?? (!entries.has(key) && stored.has(compressed));
    const file = gzip ? compressed : raw;
    if (!stored.has(file)) {
      fresh.add(file);
      stored.set(file, bytes);
      total += bytes;
    }
    if (!entries.has(key)) {
      entries.set(key, { source, sha256, ...(gzip && { gzip: true }) });
    }
    planned.push({ source, path, bytes, sha256, file, report, key, gzip, compressed });
  }
  const packed: string[] = [];
  if (total > maxAttachmentBytes && area === "artifacts") {
    // Only pack new copies. Existing review and cleanup files stay untouched on failure.
    const copies = new Map<string, Buffer>();
    for (const item of planned) {
      if (!fresh.has(item.file) || item.gzip || item.bytes > 1024 * 1024 || /\.png$/i.test(item.source)) {
        continue;
      }
      let copy = copies.get(item.file);
      if (!copy) {
        const content = item.report ?? readArtifactBytes(openSync(item.path, readFlags), "text");
        copy = gzipSync(content);
        if (copy.length >= item.bytes) {
          continue;
        }
        total -= item.bytes - copy.length;
        copies.set(item.file, copy);
      }
      item.file = item.compressed;
      item.report = copy;
      item.gzip = true;
      entries.get(item.key)!.gzip = true;
      packed.push(item.source);
    }
  }
  // Charge only the overflow to attachments. Keep a single manifest and review lifetime.
  const base = Math.max(maxAttachmentBytes, usedBytes);
  const budget: ArtifactBudget = {
    remainingBytes: base - usedBytes, additionalBytes: total - usedBytes, packed,
  };
  let limit = base;
  if (total > base && area === "artifacts" && options.resubmission) {
    limit = maxAttachmentBytes + unusedAttachmentBytes(options.resubmission);
    budget.attachmentBytes = total - base;
  }
  checkArtifactBudget(total, paths.size + reserved, budget, limit);
  if (options.preview) {
    Object.assign(options.preview, budget);
    return [];
  }
  artifactFolder(store, id, true, area);
  const created: string[] = [];
  const reviewFiles = new Set(existing.filter(entry => entry.reviewOnly).map(({ file }) => artifactFileIdentity(file)));
  const existingKeys = new Set(existing.map(({ source, sha256 }) => source + "\0" + sha256));
  const buckets = new Set<string>();
  try {
    for (const { source, path, bytes, sha256, file, report, gzip } of planned) {
      if (!reports?.has(source) && !sourcePath(root, pathParts(source))?.entry.isFile()) {
        throw new TaskboardError("ARTIFACT_CHANGED", "The selected file changed before copying.", { path });
      }
      const parent = dirname(file);
      if (!exists(parent)) buckets.add(parent);
      directory(parent, true);
      if (!exists(file)) {
        const temporary = join(parent, ".copy-" + randomUUID());
        try {
          const copy = openSync(temporary, "wx");
          try {
            if (report) {
              writeFileSync(copy, report);
            } else if (checksum(path, copy, bytes) !== sha256) {
              throw new TaskboardError("ARTIFACT_CHANGED", "The artifact changed while copying.", { path: source });
            }
            fsyncSync(copy);
          } finally {
            closeSync(copy);
          }
          verifyArtifact(temporary, sha256, gzip, bytes);
          renameSync(temporary, file);
          created.push(file);
          reviewFiles.add(artifactFileIdentity(file));
        } finally {
          removeFile(temporary);
        }
      } else {
        verifyArtifact(file, sha256, gzip, bytes);
      }
      const key = source + "\0" + sha256;
      // Earlier versions used the same manifest for submission and explicit
      // cleanup. Never reclassify a pre-existing entry or an unclaimed file.
      if (area === "artifacts" && !existingKeys.has(key)) {
        const identity = artifactFileIdentity(file);
        if (identity !== undefined && reviewFiles.has(identity)) {
          entries.get(key)!.reviewOnly = true;
        }
      }
    }
    writeJson(join(folder, "manifest.json"), [...entries.values()]);
  } catch (error) {
    for (const file of created) removeFile(file);
    for (const bucket of buckets) {
      if (exists(bucket) && !readdirSync(bucket).length) rmdirSync(bucket);
    }
    throw error;
  }
  return planned.map(({ source, sha256 }) => ({ source, sha256 }));
}

function savedChecksum(path: string, gzip?: boolean, expectedBytes?: number) {
  if (!gzip) return checksum(path, undefined, expectedBytes);
  const bytes = readArtifactBytes(openSync(path, readFlags), "text", true);
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyArtifact(path: string, sha256: string, gzip?: boolean, expectedBytes?: number): void {
  directory(dirname(path));
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.size > maxAttachmentBytes || savedChecksum(path, gzip, expectedBytes ?? entry.size) !== sha256) {
    throw new TaskboardError("ARTIFACT_CHANGED", "The file differs from the verified artifact.", { path });
  }
}

export function removeSavedSource(root: string, artifact: ReturnType<typeof artifactFiles>[number]): boolean {
  const { source, sha256, file } = artifact;
  const original = sourcePath(root, pathParts(source), true);
  if (!original) return false;
  const { path, entry } = original;
  if (!entry.isFile() || !exists(file)) return false;
  verifyArtifact(file, sha256, artifact.gzip);
  return removeMatchingFile(path, sha256, () => { sourcePath(root, pathParts(source), true); });
}

function removeMatchingFile(path: string, sha256: string, checkParents: () => void, gzip?: boolean): boolean {
  checkParents();
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before?.isFile() || before.nlink !== 1 || before.size > maxAttachmentBytes ||
      savedChecksum(path, gzip, before.size) !== sha256) return false;
  checkParents();
  const after = lstatSync(path, { throwIfNoEntry: false });
  if (!after?.isFile() || after.nlink !== 1 || after.dev !== before.dev || after.ino !== before.ino ||
      after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return false;
  removeFile(path);
  return true;
}

export function verifySavedArtifact(store: BoardStore, id: string, source: string, sha256: string, kind?: ArtifactKind): void {
  const artifact = artifactFiles(store, id).find(entry => entry.source === source && entry.sha256 === sha256);
  if (!artifact) throw new TaskboardError("ARTIFACT_NOT_FOUND", "No verified copy from the previous submission.", { source });
  if (kind) {
    const bytes = readArtifactBytes(openSavedArtifact(artifact, kind, 0).fd, kind, artifact.gzip);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new TaskboardError("ARTIFACT_CHANGED", "The saved material does not match the submitted SHA-256.", { source });
    }
    if (kind === "png") pngDimensions(bytes);
    else if (!artifactText(bytes).trim()) throw new TaskboardError("ARTIFACT_NOT_TEXT", "Include a non-empty check report.", { source });
  } else {
    verifyArtifact(artifact.file, sha256, artifact.gzip);
  }
}
