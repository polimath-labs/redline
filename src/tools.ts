import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { jsonSchema, tool } from "ai";
import type { JSONSchema7 } from "ai";
import { Schema } from "effect";
import { contextSchema, errorMessage, reviewSchema, validateReview } from "./schema";
import type { Sandbox } from "./sandbox";

const MAX_READ_BYTES = 32_768;
const MAX_READ_LINES = 400;
const MAX_RESULTS = 200;

export function effectSchema<A>(schema: Schema.ConstraintDecoder<A>) {
  const doc = Schema.toJsonSchemaDocument(schema);
  const raw: Record<string, unknown> =
    Object.keys(doc.definitions).length > 0 ? { ...doc.schema, $defs: doc.definitions } : { ...doc.schema };
  return jsonSchema<A>(raw as JSONSchema7, {
    validate: (value) => {
      try {
        return { success: true, value: Schema.decodeUnknownSync(schema)(value) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
      }
    },
  });
}

function inside(root: string, candidate: string) {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveFile(root: string, inputPath: string) {
  const candidate = isAbsolute(inputPath) ? resolve(inputPath) : resolve(root, inputPath);
  if (!existsSync(candidate)) throw new Error(`File not found: ${inputPath}`);
  const realRoot = realpathSync(root);
  const realPath = realpathSync(candidate);
  if (!inside(realRoot, realPath)) throw new Error(`Path is outside the allowed directory: ${inputPath}`);
  return realPath;
}

// Review inputs live outside the repo checkout and are addressed under /review/... (or review/...).
function resolveReadableFile(repoRoot: string, inputDir: string, inputPath: string) {
  if (inputPath.startsWith("/review/")) return resolveFile(inputDir, inputPath.slice("/review/".length));
  if (inputPath.startsWith("review/")) return resolveFile(inputDir, inputPath.slice("review/".length));
  if (inputPath.startsWith("/repo/")) return resolveFile(repoRoot, inputPath.slice("/repo/".length));
  return resolveFile(repoRoot, inputPath);
}

function globToRegExp(pattern: string) {
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      regex += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
      if (pattern[i + 2] === "/") i += 2;
      else i += 1;
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (ch && ".+^${}()|[]\\".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch ?? "";
    }
  }
  return new RegExp(`${regex}$`);
}

function walkFiles(dir: string, root: string, matcher: RegExp, results: string[]) {
  if (results.length >= MAX_RESULTS) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (results.length >= MAX_RESULTS) return;
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, root, matcher, results);
    } else if (entry.isFile()) {
      const rel = relative(root, full).split(sep).join("/");
      if (matcher.test(rel)) results.push(rel);
    }
  }
}

const readInput = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

const globInput = Schema.Struct({
  pattern: Schema.String.check(Schema.isMinLength(1)),
  path: Schema.optional(Schema.String),
});

const grepInput = Schema.Struct({
  pattern: Schema.String.check(Schema.isMinLength(1)),
  path: Schema.optional(Schema.String),
  ignoreCase: Schema.optional(Schema.Boolean),
});

const bashInput = Schema.Struct({
  command: Schema.String.check(Schema.isMinLength(1)),
  timeoutSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

export function createTools(options: {
  repoRoot: string;
  inputDir: string;
  reviewOutputPath: string;
  context: typeof contextSchema.Type;
  sandbox?: Sandbox;
  onSubmitted: () => void;
}) {
  const { repoRoot, inputDir, reviewOutputPath, context, sandbox, onSubmitted } = options;

  const baseTools = {
    read: tool({
      description:
        "Read a file from the repository or from /review/ (review inputs like /review/pr.json and /review/diff.patch) with 1-based line numbers. Use offset and limit for large files.",
      inputSchema: effectSchema(readInput),
      execute: async ({ path: inputPath, offset, limit }) => {
        try {
          const target = resolveReadableFile(repoRoot, inputDir, inputPath);
          const stat = statSync(target);
          if (!stat.isFile()) return `Not a file: ${inputPath}`;
          const buf = readFileSync(target);
          if (buf.subarray(0, 8000).includes(0)) return `Binary file (${stat.size} bytes): ${inputPath}`;
          const lines = buf.toString("utf8").split("\n");
          const start = Math.max(1, offset ?? 1);
          const count = Math.min(limit ?? MAX_READ_LINES, MAX_READ_LINES);
          const slice = lines.slice(start - 1, start - 1 + count);
          const out: string[] = [];
          let bytes = 0;
          let endLine = start - 1;
          for (let i = 0; i < slice.length; i++) {
            const formatted = `${start + i} | ${slice[i] ?? ""}`;
            if (bytes + formatted.length + 1 > MAX_READ_BYTES && out.length > 0) break;
            out.push(formatted);
            bytes += formatted.length + 1;
            endLine = start + i;
          }
          const header = endLine < lines.length
            ? `${inputPath} (lines ${start}-${endLine} of ${lines.length}; use offset=${endLine + 1} for more)\n`
            : `${inputPath} (lines ${start}-${endLine} of ${lines.length})\n`;
          return header + out.join("\n");
        } catch (error) {
          return `Read failed: ${errorMessage(error)}`;
        }
      },
    }),

    glob: tool({
      description: "List repository files matching a glob pattern such as **/*.ts or src/**.",
      inputSchema: effectSchema(globInput),
      execute: async ({ pattern, path: subPath }) => {
        try {
          const base = subPath ? resolveFile(repoRoot, subPath) : repoRoot;
          if (!statSync(base).isDirectory()) return `Not a directory: ${subPath}`;
          const matches: string[] = [];
          walkFiles(base, repoRoot, globToRegExp(pattern), matches);
          matches.sort();
          if (matches.length === 0) return "No matching files.";
          const suffix = matches.length >= MAX_RESULTS ? `\n(truncated at ${MAX_RESULTS} files)` : "";
          return matches.join("\n") + suffix;
        } catch (error) {
          return `Glob failed: ${errorMessage(error)}`;
        }
      },
    }),

    grep: tool({
      description: "Search repository files with a regular expression. Returns path:line:text matches.",
      inputSchema: effectSchema(grepInput),
      execute: async ({ pattern, path: subPath, ignoreCase }) => {
        try {
          const scope = subPath ? relative(repoRoot, resolveFile(repoRoot, subPath)) || "." : ".";
          const args = ["grep", "-n", "-I", "-E", "--untracked"];
          if (ignoreCase) args.push("-i");
          args.push("-e", pattern, "--", scope);
          let raw = "";
          try {
            raw = execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: 30_000 });
          } catch (error) {
            const status = (error as { status?: number }).status;
            if (status === 1) return "No matches.";
            throw error;
          }
          const lines = raw.split("\n").filter(Boolean);
          const out: string[] = [];
          let bytes = 0;
          for (const line of lines.slice(0, MAX_RESULTS)) {
            if (bytes + line.length + 1 > MAX_READ_BYTES && out.length > 0) break;
            out.push(line);
            bytes += line.length + 1;
          }
          const suffix = out.length < lines.length ? `\n(showing ${out.length} of ${lines.length} matches)` : "";
          return out.join("\n") + suffix;
        } catch (error) {
          return `Grep failed: ${errorMessage(error)}`;
        }
      },
    }),

    submit_review: tool({
      description:
        "Submit the finished review. Use status incomplete only when changed code you needed went unread, and list it in gaps. findings holds new findings only, each on a line the PR adds. previous gives every earlier finding from pr.json a status: fixed only when the current code no longer has the defect, otherwise open.",
      inputSchema: effectSchema(reviewSchema),
      execute: async (input) => {
        try {
          writeFileSync(reviewOutputPath, JSON.stringify(validateReview(input, context), null, 2));
          onSubmitted();
          return "Review submitted. End the session now.";
        } catch (error) {
          return `Review not submitted: ${errorMessage(error)}`;
        }
      },
    }),
  };

  if (!sandbox) return baseTools;

  return {
    ...baseTools,
    bash: tool({
      description:
        "Run a shell command inside a networkless read-only container. The repository is mounted read-only at /repo (working directory), review inputs at /review, and /tmp is writable scratch space. Use this for git log, git blame, offline typecheck/lint checks, or searching pipelines.",
      inputSchema: effectSchema(bashInput),
      execute: async ({ command, timeoutSeconds }) => sandbox.exec(command, timeoutSeconds),
    }),
  };
}
