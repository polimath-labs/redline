import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { tool } from "ai";
import { Schema } from "effect";
import { inputDir, runProcess } from "./github";
import { runInSandbox } from "./sandbox";
import { type contextSchema, errorMessage, reviewSchema, validateReview } from "./schema";

const MAX_BYTES = 32_768;
const MAX_RESULTS = 200;
const repoRoot: string = process.cwd();

// Use PCRE when git supports it so patterns like \d+ match.
const grepRegexFlag: "-P" | "-E" =
  spawnSync("git", ["grep", "-P", "-q", "-e", "\\d", "--", ":(exclude)*"], { cwd: repoRoot, stdio: "ignore" }).status === 1 ? "-P" : "-E";

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveFile(root: string, inputPath: string): string {
  const candidate = isAbsolute(inputPath) ? resolve(inputPath) : resolve(root, inputPath);
  if (!existsSync(candidate)) throw new Error(`File not found: ${inputPath}`);
  const realPath = realpathSync(candidate);
  if (!inside(realpathSync(root), realPath)) throw new Error(`Path is outside the allowed directory: ${inputPath}`);
  return realPath;
}

// Review inputs live outside the repo checkout and are addressed under /review/... (or review/...).
function resolveReadablePath(inputPath?: string): { root: string; prefix: string; target: string } {
  if (!inputPath || inputPath === "/repo" || inputPath === "/repo/") {
    return { root: repoRoot, prefix: "", target: resolveFile(repoRoot, ".") };
  }
  if (inputPath === "/review" || inputPath === "/review/" || inputPath === "review" || inputPath === "review/") {
    return { root: inputDir, prefix: "/review/", target: resolveFile(inputDir, ".") };
  }
  if (inputPath.startsWith("/review/")) {
    return { root: inputDir, prefix: "/review/", target: resolveFile(inputDir, inputPath.slice("/review/".length)) };
  }
  if (inputPath.startsWith("review/")) {
    return { root: inputDir, prefix: "/review/", target: resolveFile(inputDir, inputPath.slice("review/".length)) };
  }
  if (inputPath.startsWith("/repo/")) {
    return { root: repoRoot, prefix: "", target: resolveFile(repoRoot, inputPath.slice("/repo/".length)) };
  }
  return { root: repoRoot, prefix: "", target: resolveFile(repoRoot, inputPath) };
}

// Keeps whole lines within MAX_BYTES. A longer first line, such as minified code, is cut.
function fitLines(lines: string[]): string[] {
  let bytes = 0;
  for (const [index, line] of lines.entries()) {
    bytes += Buffer.byteLength(line, "utf8") + 1;
    if (bytes > MAX_BYTES) return index === 0 ? [`${line.slice(0, MAX_BYTES)} (line cut)`] : lines.slice(0, index);
  }
  return lines;
}

export const read = tool({
  description:
    "Read a file from the repository or /review/ (such as /review/pr.json and /review/diff.patch) with 1-based line numbers. On patch files, shown numbers are patch lines, not target file lines. Output caps at 32 KiB; use offset and limit for large files.",
  inputSchema: Schema.toStandardJSONSchemaV1(
    Schema.toStandardSchemaV1(
      Schema.Struct({
        path: Schema.String.check(Schema.isMinLength(1)),
        offset: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
        limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      }),
    ),
  ),
  execute: async ({ path: inputPath, offset = 1, limit }) => {
    try {
      const { target } = resolveReadablePath(inputPath);
      const stat = statSync(target);
      if (!stat.isFile()) return `Not a file: ${inputPath}`;
      const buf = readFileSync(target);
      if (buf.subarray(0, 8000).includes(0)) return `Binary file (${stat.size} bytes): ${inputPath}`;
      const lines = buf.toString("utf8").split("\n");
      const slice = limit ? lines.slice(offset - 1, offset - 1 + limit) : lines.slice(offset - 1);
      const shown = fitLines(slice.map((line, index) => `${offset + index} | ${line}`));
      const end = offset + shown.length - 1;
      const more = end < lines.length ? `; use offset=${end + 1} for more` : "";
      return `${inputPath} (lines ${offset}-${end} of ${lines.length}${more})\n${shown.join("\n")}`;
    } catch (error) {
      return `Read failed: ${errorMessage(error)}`;
    }
  },
});

export const glob = tool({
  description:
    "List files matching a glob pattern such as **/*.ts or src/**. Respects .gitignore in the repository. Accepts repository paths, /repo/..., or /review/....",
  inputSchema: Schema.toStandardJSONSchemaV1(
    Schema.toStandardSchemaV1(
      Schema.Struct({
        pattern: Schema.String.check(Schema.isMinLength(1)),
        path: Schema.optional(Schema.String),
      }),
    ),
  ),
  execute: async ({ pattern, path: subPath }, { abortSignal }) => {
    try {
      const { root, prefix, target: base } = resolveReadablePath(subPath);
      if (!statSync(base).isDirectory()) return `Not a directory: ${subPath}`;
      const realRoot = realpathSync(root);
      let candidates: string[];
      if (root === inputDir) {
        candidates = globSync(pattern, { cwd: base });
      } else {
        const result = await runProcess("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
          cwd: base,
          timeoutMs: 30_000,
          maxBuffer: 10 * 1024 * 1024,
          abortSignal,
        });
        if (result.aborted) return "Glob aborted.";
        if (result.timedOut) return "Glob failed: timed out.";
        if (result.status !== 0) return `Glob failed: ${result.error?.message ?? result.stderr.trim()}`;
        const normalized = pattern.replace(/^(?:\.\/)+/, "");
        candidates = result.stdout.split("\0").filter((entry) => entry && matchesGlob(entry, normalized));
      }
      const files = Array.from(
        new Set(
          candidates
            .map((entry) => join(base, entry))
            .filter((full) => existsSync(full) && statSync(full).isFile())
            .map((full) => realpathSync(full))
            .filter((real) => inside(realRoot, real))
            .map((real) => prefix + relative(realRoot, real).split(sep).join("/")),
        ),
      ).sort();
      if (files.length === 0) return "No matching files.";
      const suffix = files.length > MAX_RESULTS ? `\n(showing ${MAX_RESULTS} of ${files.length} files)` : "";
      return files.slice(0, MAX_RESULTS).join("\n") + suffix;
    } catch (error) {
      return `Glob failed: ${errorMessage(error)}`;
    }
  },
});

export const grep = tool({
  description:
    "Search files with a regular expression (PCRE when supported, such as \\d+ or \\bword\\b). Returns path:line:text matches. Accepts repository paths, /repo/..., or /review/....",
  inputSchema: Schema.toStandardJSONSchemaV1(
    Schema.toStandardSchemaV1(
      Schema.Struct({
        pattern: Schema.String.check(Schema.isMinLength(1)),
        path: Schema.optional(Schema.String),
        ignoreCase: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  execute: async ({ pattern, path: subPath, ignoreCase }, { abortSignal }) => {
    try {
      const { root, prefix, target } = resolveReadablePath(subPath);
      const scope = relative(realpathSync(root), target) || ".";
      const args =
        root === inputDir
          ? ["grep", "--no-index", "-n", "-I", grepRegexFlag, ...(ignoreCase ? ["-i"] : []), "-e", pattern, "--", scope]
          : ["grep", "-n", "-I", grepRegexFlag, "--untracked", ...(ignoreCase ? ["-i"] : []), "-e", pattern, "--", scope];
      const result = await runProcess("git", args, { cwd: root, timeoutMs: 30_000, maxBuffer: 10 * 1024 * 1024, abortSignal });
      if (result.aborted) return "Grep aborted.";
      if (result.timedOut) return "Grep failed: timed out.";
      // git grep exits 1 when nothing matches.
      if (result.status === 1) return "No matches.";
      if (result.status !== 0) return `Grep failed: ${result.error?.message ?? result.stderr.trim()}`;
      const lines = result.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => (prefix ? `${prefix}${line}` : line));
      const shown = fitLines(lines.slice(0, MAX_RESULTS));
      const suffix = shown.length < lines.length ? `\n(showing ${shown.length} of ${lines.length} matches)` : "";
      return shown.join("\n") + suffix;
    } catch (error) {
      return `Grep failed: ${errorMessage(error)}`;
    }
  },
});

// The review loop stops once outputPath exists.
export function submitReview(context: typeof contextSchema.Type, outputPath: string) {
  return tool({
    description:
      "Submit the finished review. Use status incomplete only when changed code you needed went unread, and list it in gaps. findings holds new findings only, each on an added line (side RIGHT, default) or a deleted line (side LEFT) when a removal causes the bug. previous gives every earlier finding from pr.json a status: fixed only when the current code no longer has the defect, otherwise open.",
    inputSchema: Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(reviewSchema)),
    execute: async (input) => {
      try {
        writeFileSync(outputPath, JSON.stringify(validateReview(input, context), null, 2));
        return "Review submitted. End the session now.";
      } catch (error) {
        return `Review not submitted:\n${errorMessage(error)}`;
      }
    },
  });
}

export function shell(container: string) {
  return tool({
    description:
      "Run a shell command inside a networkless read-only container. The repository is mounted read-only at /repo (working directory), setup tools sit read-only at /home/redline, review inputs sit at /review, and /tmp is writable scratch space. Timeout defaults to 120s (max 120s), and output keeps head and tail up to 32 KiB. Use this for git log, git blame, or offline typecheck, lint, test, and build checks.",
    inputSchema: Schema.toStandardJSONSchemaV1(
      Schema.toStandardSchemaV1(
        Schema.Struct({
          command: Schema.String.check(Schema.isMinLength(1)),
          timeoutSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
        }),
      ),
    ),
    execute: async ({ command, timeoutSeconds }, { abortSignal }) => runInSandbox(container, command, timeoutSeconds, abortSignal),
  });
}
