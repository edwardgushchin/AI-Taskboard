import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { crc32, gunzipSync } from "node:zlib";
import { Gunzip } from "fflate";
import type { RunActivity } from "../cli/model.ts";

const escapeOrQuote = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])|["\\\x00-\x1f]/g;
const quote = /"/g;
const decodeString = (raw: string): string => JSON.parse('"' + Buffer.from(raw, "latin1").toString() + '"');

// Large JSON strings are scanned in chunks and replaced by references before JSON.parse.
// Latin-1 keeps byte offsets exact. Escapes stay whole across reads and excerpt boundaries.
function scanHistory(limit: number, omitted: string, readRange: (offset: number, length: number) => Buffer) {
  const prefix = randomUUID() + ":";
  const maxHead = limit * 6;
  const maxTail = 64 * 6;
  const strings = new Map<string, { offset: number; length: number; preview: string }>();
  const compact = new WeakSet<RunActivity>();
  const json: string[] = [];
  let start: number | undefined;
  let head = "";
  let tail: string[] = [];
  let tailSize = 0;

  function append(raw: string, escape = false) {
    if (head.length < maxHead) {
      head += escape ? raw : raw.slice(0, maxHead - head.length);
    }
    if (!raw) {
      return;
    }
    const piece = escape ? raw : raw.slice(-maxTail);
    tail.push(piece);
    tailSize += piece.length;
    while (tailSize - tail[0].length >= maxTail) {
      tailSize -= tail.shift()!.length;
    }
  }

  let bytesRead = 0;
  let carry = "";
  function push(buffer: Buffer) {
    if (!buffer.length) {
      return;
    }
    const offset = bytesRead - carry.length;
    const chunk = carry + buffer.toString("latin1");
    bytesRead += buffer.length;
    carry = "";
    let cursor = 0;
    while (cursor < chunk.length) {
      const pattern = start === undefined ? quote : escapeOrQuote;
      pattern.lastIndex = cursor;
      const token = pattern.exec(chunk);
      const before = chunk.slice(cursor, token?.index ?? chunk.length);
      if (start === undefined) {
        json.push(before);
        if (token) {
          start = offset + token.index + 1;
        }
      } else {
        append(before);
        if (token?.[0] === '"') {
          const length = offset + token.index - start;
          if (length <= maxHead) {
            json.push('"' + head + '"');
          } else {
            const marker = prefix + strings.size;
            strings.set(marker, {
              offset: start,
              length,
              preview: decodeString(head).slice(0, limit - 64) + omitted + decodeString(tail.join("")).slice(-64),
            });
            json.push(JSON.stringify(marker));
          }
          start = undefined;
          head = "";
          tail = [];
          tailSize = 0;
        } else if (token?.[0] === "\\" && chunk.length - token.index < 6) {
          carry = chunk.slice(token.index);
          break;
        } else if (token) {
          if (token[0].length === 1) {
            throw new Error("Invalid reviewer journal string.");
          }
          append(token[0], true);
        }
      }
      cursor = pattern.lastIndex || chunk.length;
    }
  }

  function finish(position?: number) {
    if (start !== undefined) {
      throw new Error("Unterminated reviewer journal string.");
    }
    const saved = JSON.parse(Buffer.from(json.join(""), "latin1").toString(), function (key, value) {
      const entry = typeof value === "string" && strings.get(value);
      if (!entry) {
        return value;
      }
      if (key === "text" && this.type === "commandExecution") {
        compact.add(this);
        return entry.preview;
      }
      const original = readRange(entry.offset, entry.length);
      return JSON.parse('"' + original.toString() + '"');
    });
    if (position !== undefined && compact.has(saved)) {
      saved.reviewerOutputPosition = position;
    } else if (Array.isArray(saved)) {
      for (const attempt of saved) {
        attempt.items?.forEach((item: RunActivity, position: number) => {
          if (compact.has(item)) {
            item.reviewerOutputPosition = position;
          }
        });
      }
    }
    return saved;
  }
  return { push, finish };
}

export function readLegacyReviewerJson(path: string, limit: number, omitted: string): unknown {
  if (!lstatSync(path).isFile()) {
    throw new Error("Invalid reviewer chat file.");
  }
  const fd = openSync(path, "r");
  try {
    const scanner = scanHistory(limit, omitted, (start, length) => {
      const original = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const count = readSync(fd, original, offset, length - offset, start + offset);
        if (!count) {
          throw new Error("Reviewer journal changed during reading.");
        }
        offset += count;
      }
      return original;
    });
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) {
        return scanner.finish();
      }
      scanner.push(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}

export const maxPackedReviewerEntryBytes = 128 * 1024 * 1024;

// Maintenance used to gzip the entire JSON item. Feed the same scanner a bounded
// stream and check the single-member gzip trailer before exposing the preview.
export function packedReviewerItem(bytes: Uint8Array, position: number, limit: number, omitted: string): RunActivity {
  const packed = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const scanner = scanHistory(limit, omitted, (start, length) =>
    gunzipSync(packed, { maxOutputLength: maxPackedReviewerEntryBytes }).subarray(start, start + length));
  let size = 0;
  let checksum = 0;
  const decoder = new Gunzip(chunk => {
    size += chunk.length;
    if (size > maxPackedReviewerEntryBytes) {
      throw new Error("Reviewer entry is too large.");
    }
    checksum = crc32(chunk, checksum);
    scanner.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length));
  });
  const block = 4096;
  for (let offset = 0; offset < packed.length; offset += block) {
    decoder.push(packed.subarray(offset, offset + block), offset + block >= packed.length);
  }
  if (packed.length < 18 || packed.readUInt32LE(packed.length - 8) !== checksum ||
      packed.readUInt32LE(packed.length - 4) !== size) {
    throw new Error("Corrupt compressed reviewer entry.");
  }
  return scanner.finish(position);
}
