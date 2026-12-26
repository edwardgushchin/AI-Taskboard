import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkProfile } from "../desktop/project-check-settings.ts";
import { reports } from "../desktop/project-check-runner.ts";
import { verifySavedArtifact } from "./artifacts.ts";
import { TaskboardError, type Task } from "./model.ts";
import { exists, readJson, writeJson, type BoardStore } from "./storage.ts";

type Binding = Pick<Task, "id" | "revision" | "result"> & { targetHead: string | null; reviewModeVersion?: number | null };

function requiredReports(data: Binding) {
  return data.result?.boardChecks?.filter(check => check.mode === "required" && check.source) ?? [];
}

function receipt(project: string, data: Binding) {
  return join(reports(checkProfile(), project), data.id + ".review");
}

function binding({ revision, targetHead, reviewModeVersion }: Pick<Binding, "revision" | "targetHead" | "reviewModeVersion">) {
  return { revision, targetHead, reviewModeVersion: reviewModeVersion ?? null };
}

export function beginCheckReview(project: string, data: Binding) {
  const required = requiredReports(data);
  if (!required.length) return;
  const file = receipt(project, data);
  const attempt = randomUUID();
  writeJson(file, { attempt });
  const offsets = new Map(required.map(check => [check.sha256, 0]));
  return {
    page(args: Record<string, unknown>, response: unknown) {
      const page = response as { text?: string; source?: string; sha256?: string; nextOffset?: number };
      if (args.revision !== data.revision || args.format !== "text" || !page?.text ||
          page.source !== args.source || page.sha256 !== args.sha256 ||
          offsets.get(page.sha256) !== (args.offset ?? 0)) return;
      offsets.set(page.sha256, page.nextOffset ?? -1);
    },
    complete(evidence: (string | null)[]) {
      const sources = data.result?.boardChecks?.flatMap(check => check.source ? [check.source] : []) ?? [];
      const assessments = evidence.map(item => {
        const text = sources.reduce((remaining, source) => remaining.replaceAll(source, ""), item ?? "");
        return /[\p{L}\p{N}]/u.test(text);
      });
      const reads = required.map(({ source, sha256 }) => {
        const index = evidence.findIndex((item, i) => assessments[i] && item?.includes(source!));
        if (offsets.get(sha256) !== -1 || index < 0) {
          throw new TaskboardError("REVIEW_REPORT_INVALID",
            "Read all pages with task_review_artifact and assess " + source + " by filename in the relevant criterion.");
        }
        return { source, sha256, criterion: index + 1 };
      });
      if ((readJson(file) as { attempt: string }).attempt !== attempt) {
        throw new TaskboardError("REVISION_CONFLICT", "Another review started.");
      }
      writeJson(file, { attempt, ...binding(data), reads, evidence });
    },
  };
}

export function requireCheckReview(store: BoardStore, task: Task, targetHead: string | null,
  reviewModeVersion: number | undefined, evidence: string[]) {
  const data = { ...task, targetHead, reviewModeVersion };
  const required = requiredReports(data);
  if (!required.length) return;
  const file = receipt(store.location.root, data);
  const saved = exists(file) ? readJson(file) as ReturnType<typeof binding> & {
    attempt: string; reads?: { source: string; sha256: string; criterion: number }[]; evidence?: string[];
  } : undefined;
  if (!saved?.reads || saved.reads.length !== required.length ||
      !isDeepStrictEqual(binding(saved), binding(data)) ||
      !isDeepStrictEqual(saved.evidence, evidence) ||
      !required.every(({ source, sha256 }, index) => {
        const read = saved.reads![index];
        return read.source === source && read.sha256 === sha256 && evidence[read.criterion - 1]?.includes(read.source);
      })) {
    throw new TaskboardError("VERIFICATION_REQUIRED", "Read and assess each required board report in this review.");
  }
  for (const { source, sha256 } of saved.reads) {
    verifySavedArtifact(store, task.id, source, sha256, "text");
  }
  return { attempt: saved.attempt, reads: saved.reads };
}
