import { readFileSync } from "node:fs";
import { Schema } from "effect";

const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const reasonMax = 500;
const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const timeoutMinutesSchema = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(60));
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));

export function parseTimeout(raw?: string): number {
  const value = raw?.trim() ?? "";
  if (!value) return 15;
  if (/^\d+$/.test(value)) {
    try {
      return Schema.decodeUnknownSync(timeoutMinutesSchema)(Number(value));
    } catch {
      // Fall through to the readable error below.
    }
  }
  throw new Error(`Invalid timeout "${raw}". Use a whole number of minutes (1 to 60).`);
}

export const reviewSchema = Schema.Struct({
  status: Schema.Literals(["complete", "incomplete"]),
  changes: Schema.Array(text(160)).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  checked: Schema.Array(text(160)).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  gaps: Schema.Array(text(250)).check(Schema.isMaxLength(6)),
  nitpicks: Schema.Array(text(250)),
  mergeRisk: Schema.Struct({
    level: Schema.Literals(["low", "medium", "high"]),
    reason: text(reasonMax),
  }),
  findings: Schema.Array(Schema.Struct({
    severity: Schema.Literals(["high", "medium", "low"]),
    path: text(500),
    line: positiveInt,
    title: text(100),
    problem: text(500),
    fix: text(350),
  })),
  previous: Schema.Array(Schema.Struct({
    id: positiveInt,
    status: Schema.Literals(["open", "fixed"]),
  })),
});

// Written by the resolve step. Instructions are data and never reach a shell.
export const triggerSchema = Schema.Struct({
  pr: positiveInt,
  head: sha,
  base: sha,
  baseRef: Schema.String,
  manual: Schema.Boolean,
  full: Schema.Boolean,
  timeout: Schema.optional(timeoutMinutesSchema),
  instructions: Schema.String,
});

export const runSchema = Schema.Struct({
  repository: Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)),
  pr: positiveInt,
  head: sha,
  base: sha,
  failOn: Schema.Literals(["high", "medium", "never"]),
});

// An unresolved finding from an earlier review. The id is its inline comment's id.
export const previousSchema = Schema.Struct({
  id: positiveInt,
  thread: Schema.String,
  severity: Schema.Literals(["high", "medium", "low"]),
  title: Schema.String,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
  url: Schema.String,
});

export const contextSchema = Schema.Struct({
  ...runSchema.fields,
  mode: Schema.Literals(["full", "incremental", "revisit"]),
  timeout: Schema.optional(timeoutMinutesSchema),
  since: Schema.NullOr(sha),
  baseRef: Schema.String,
  patchId: Schema.optional(Schema.String),
  previous: Schema.Array(previousSchema),
  addedLines: Schema.Record(Schema.String, Schema.Array(positiveInt)),
});

export const marker = "<!-- redline -->";

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function readJson<A>(path: string, schema: Schema.ConstraintDecoder<A>) {
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  return Schema.decodeUnknownSync(schema)(data);
}

function nearestLines(lines: readonly number[], target: number): number[] {
  return [...lines].toSorted((a, b) => Math.abs(a - target) - Math.abs(b - target)).slice(0, 4).toSorted((a, b) => a - b);
}

export function validateReview(input: unknown, context: typeof contextSchema.Type) {
  const report = Schema.decodeUnknownSync(reviewSchema, { onExcessProperty: "error" })(input);
  const errors: string[] = [];

  const validIds = new Set(context.previous.map((finding) => finding.id));
  const unknownIds = report.previous.filter((entry) => !validIds.has(entry.id)).map((entry) => entry.id);
  if (unknownIds.length > 0) {
    const allowed = context.previous.length > 0 ? ` Valid ids: ${context.previous.map((f) => f.id).join(", ")}.` : " There are no open previous findings.";
    errors.push(`Unknown previous finding id(s): ${unknownIds.join(", ")}.${allowed}`);
  }
  if (report.status === "incomplete" && report.gaps.length === 0) {
    errors.push("An incomplete review must list the changed code it didn't read in gaps.");
  }
  if (report.status === "complete" && report.gaps.length > 0) {
    errors.push("A complete review must leave gaps empty. Drop skipped bulk files from gaps, or set status to incomplete.");
  }

  const seen = new Set<string>();
  for (const finding of report.findings) {
    const valid = context.addedLines[finding.path];
    if (!valid?.includes(finding.line)) {
      const hint = valid && valid.length > 0 ? ` (nearest added lines: ${nearestLines(valid, finding.line).join(", ")})` : " (file has no added lines in this PR)";
      errors.push(`Finding must target an added line: ${finding.path}:${finding.line}${hint}`);
    }
    const earlier = context.previous.find((item) => item.path === finding.path && item.title.toLowerCase() === finding.title.toLowerCase());
    if (earlier) errors.push(`Finding ${earlier.id} already reports "${finding.title}" in ${finding.path}. Give its status in previous instead.`);
    const key = `${finding.path}:${finding.line}:${finding.title.toLowerCase()}`;
    if (seen.has(key)) errors.push(`Duplicate finding: ${key}`);
    seen.add(key);
  }

  const prose = [
    report.mergeRisk.reason,
    ...report.changes,
    ...report.checked,
    ...report.gaps,
    ...report.nitpicks,
    ...report.findings.flatMap((finding) => [finding.title, finding.problem, finding.fix]),
  ].join("\n");
  for (const finding of context.previous) {
    // GitHub comment IDs are large integers; small numbers can appear as counts or line numbers.
    if (finding.id < 10_000) continue;
    if (prose.replaceAll(finding.url, "").includes(String(finding.id))) {
      errors.push(
        `Do not write finding id ${finding.id} in review text. Link it as [${finding.title}](${finding.url}) or refer to it by title; ids belong only in previous.`,
      );
    }
  }

  if (errors.length > 0) throw new Error(errors.join("\n"));

  // Raise merge risk instead of failing the submission.
  const fixed = new Set(report.previous.filter((entry) => entry.status === "fixed").map((entry) => entry.id));
  const open = [...report.findings, ...context.previous.filter((finding) => !fixed.has(finding.id))];
  const has = (severity: "high" | "medium") => open.some((finding) => finding.severity === severity);
  let level = report.mergeRisk.level;
  if (has("high")) level = "high";
  else if (level === "low" && (report.status === "incomplete" || has("medium"))) level = "medium";

  const priority = { high: 0, medium: 1, low: 2 };
  const note = ` (Raised to ${level} due to open findings or incomplete coverage.)`;
  const reason =
    level !== report.mergeRisk.level
      ? `${report.mergeRisk.reason.slice(0, reasonMax - note.length)}${note}`
      : report.mergeRisk.reason;
  return {
    ...report,
    mergeRisk: { level, reason },
    findings: report.findings.toSorted((a, b) => priority[a.severity] - priority[b.severity]),
  };
}
