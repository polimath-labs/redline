import { execFile, execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Schema } from "effect";
import { errorMessage } from "./schema";

export const redlineDir = process.env.REDLINE_DIR || join(process.env.RUNNER_TEMP || tmpdir(), "redline");
export const stateDir = join(redlineDir, "state");
export const inputDir = join(redlineDir, "input");
export const homeDir = join(redlineDir, "home");

const userSchema = Schema.NullOr(Schema.Struct({ login: Schema.String, type: Schema.String }));

export const pullSchema = Schema.Struct({
  title: Schema.String,
  user: userSchema,
  body: Schema.NullOr(Schema.String),
  state: Schema.String,
  draft: Schema.Boolean,
  head: Schema.Struct({ sha: Schema.String, ref: Schema.optional(Schema.String) }),
  base: Schema.optional(Schema.Struct({ ref: Schema.String })),
});

export const commentSchema = Schema.Struct({
  id: Schema.optional(Schema.Number),
  body: Schema.NullOr(Schema.String),
  user: userSchema,
  author_association: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  submitted_at: Schema.optional(Schema.NullOr(Schema.String)),
  commit_id: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.String),
  line: Schema.optional(Schema.NullOr(Schema.Number)),
});

export function safeText(text: string) {
  return text.replaceAll(/<!--[\s\S]*?-->/g, "").replaceAll(/@(?=[\w-])/g, "@​");
}

export function log(message: string) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
}

export function output(name: string, value: string) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

export function command(program: string, args: string[], input?: string) {
  return execFileSync(program, args, { input, encoding: "utf8", stdio: "pipe", maxBuffer: 50 * 1024 * 1024, timeout: 120_000 });
}

// Async, so callers can send independent requests together.
export async function ghApi(args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024, timeout: 120_000 });
  return stdout;
}

export async function api<A>(args: string[], schema: Schema.ConstraintDecoder<A>): Promise<A> {
  const data: unknown = JSON.parse(await ghApi(args));
  return Schema.decodeUnknownSync(schema)(data);
}

export async function pages<A>(path: string, schema: Schema.ConstraintDecoder<A>): Promise<A[]> {
  return (await api(["--paginate", "--slurp", path], Schema.Array(Schema.Array(schema)))).flat();
}

export async function main(run: () => void | Promise<void>) {
  try {
    await run();
  } catch (error) {
    log(`Redline failed: ${safeText(errorMessage(error))}`);
    process.exitCode = 1;
  }
}
