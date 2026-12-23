// Decides whether this event starts a review and pins it to the PR's current head.
// It imports nothing heavy so it runs before checkout and installs, and costs nothing when it declines.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Pull = { number: number; state: string; draft: boolean; headSha: string; headRepo: string; baseSha: string; baseRef: string };

const repository = process.env.GITHUB_REPOSITORY ?? "";
const gh = (...args: string[]): unknown => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", stdio: "pipe", timeout: 60_000 }));
// Reads a nested field from parsed JSON without trusting its shape.
function get(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>((current, key) => (typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined), value);
}
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number => (typeof value === "number" ? value : 0);
const output = (name: string, value: string) => appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/null", `${name}=${value}\n`);

function stop(reason: string): never {
  console.log(`::notice::${reason}`);
  output("run", "false");
  process.exit(0);
}

function react(id: number, content: "eyes" | "confused") {
  try {
    gh(`repos/${repository}/issues/comments/${id}/reactions`, "--method", "POST", "-f", `content=${content}`);
  } catch {
    console.log(`::warning::Couldn't react to comment ${id}. The review continues.`);
  }
}

// "/redline review [--full] [--timeout=<1-60>] [instructions]" at the very start of a comment.
function parse(body: string) {
  const match = /^\/redline review(?=\s|$)([\s\S]*)$/.exec(body);
  if (!match) return undefined;
  let rest = (match[1] ?? "").trim();
  let full = false;
  let timeout: number | undefined;
  let valid = true;

  while (rest.startsWith("--")) {
    if (!full && /^--full(?=\s|$)/.test(rest)) {
      full = true;
      rest = rest.slice(6).trim();
      continue;
    }
    const timeoutMatch = /^--timeout(?:=|[ \t]+)(\S+)(?=\s|$)/.exec(rest);
    if (timeout === undefined && timeoutMatch) {
      const value = timeoutMatch[1] ?? "";
      const minutes = /^\d+$/.test(value) ? Number(value) : 0;
      if (minutes < 1 || minutes > 60) {
        valid = false;
        break;
      }
      timeout = minutes;
      rest = rest.slice(timeoutMatch[0].length).trim();
      continue;
    }
    valid = false;
    break;
  }

  const instructions = rest.replaceAll("\r\n", "\n");
  return { full, timeout, instructions, valid: valid && instructions.length <= 4000 };
}

function check(pull: Pull) {
  if (pull.state !== "open") return "Redline skips closed pull requests.";
  if (pull.draft) return "Redline skips draft pull requests.";
  // Fork PRs are skipped: their files could prompt-inject the model into leaking the user's API key.
  if (pull.headRepo !== repository) return "Redline skips pull requests from forks.";
  return undefined;
}

const name = process.env.GITHUB_EVENT_NAME;
const event: unknown = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
const action = text(get(event, "action"));
let number = 0;
let request: { manual: boolean; full: boolean; timeout?: number; instructions: string } = { manual: false, full: false, instructions: "" };
let commentId = 0;

if (name === "pull_request") {
  if (action === "closed") stop("Redline skips closed pull requests.");
  number = count(get(event, "pull_request", "number"));
} else if (name === "issue_comment") {
  const id = count(get(event, "comment", "id"));
  const login = text(get(event, "comment", "user", "login"));
  if (action !== "created" || !get(event, "issue", "pull_request") || !id || !login) stop("Not a new comment on a pull request.");
  const command = parse(text(get(event, "comment", "body")));
  if (!command) stop("The comment isn't a Redline command.");
  if (get(event, "comment", "user", "type") !== "User") stop("Only people can request a review.");
  // Ask GitHub for the commenter's access. Write, maintain and admin all report write or admin here.
  let permission = "none";
  try {
    permission = text(get(gh(`repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`), "permission"));
  } catch {
    permission = "none";
  }
  if (permission !== "write" && permission !== "admin") stop("Only people with write access can request a review.");
  commentId = id;
  if (!command.valid) {
    react(commentId, "confused");
    stop("Unsupported command. Use /redline review, optionally --full or --timeout=<1-60>, then instructions under 4,000 characters.");
  }
  number = count(get(event, "issue", "number"));
  request = {
    manual: true,
    full: command.full,
    ...(command.timeout !== undefined ? { timeout: command.timeout } : {}),
    instructions: command.instructions,
  };
} else {
  stop(`Redline doesn't handle ${name} events.`);
}

if (!number) stop("The event has no pull request.");
// The event already carries the pull request. Comments don't include it, and a re-run replays the old event, so those ask GitHub.
const fresh = name === "pull_request" && process.env.GITHUB_RUN_ATTEMPT === "1";
const data = fresh ? get(event, "pull_request") : gh(`repos/${repository}/pulls/${number}`);
const pull: Pull = {
  number: count(get(data, "number")),
  state: text(get(data, "state")),
  draft: get(data, "draft") === true,
  headSha: text(get(data, "head", "sha")),
  headRepo: text(get(data, "head", "repo", "full_name")),
  baseSha: text(get(data, "base", "sha")),
  baseRef: text(get(data, "base", "ref")),
};
const problem = check(pull);
if (problem) {
  if (commentId) react(commentId, "confused");
  stop(problem);
}
if (!pull.number || !pull.baseRef || !/^[a-f0-9]{40}$/.test(pull.headSha) || !/^[a-f0-9]{40}$/.test(pull.baseSha)) throw new Error("GitHub returned an unexpected pull request.");
if (commentId) react(commentId, "eyes");

// The request, with any instructions, goes to a private state file. Only the PR number and head SHA reach step outputs.
const root = process.env.REDLINE_DIR || join(process.env.RUNNER_TEMP || tmpdir(), "redline");
const trigger = join(root, "state", "trigger.json");
mkdirSync(dirname(trigger), { recursive: true });
writeFileSync(trigger, JSON.stringify({ pr: pull.number, head: pull.headSha, base: pull.baseSha, baseRef: pull.baseRef, ...request }, null, 2));
output("run", "true");
output("pr", String(pull.number));
output("head", pull.headSha);
console.log(`Reviewing PR #${pull.number} at ${pull.headSha}${request.manual ? " on request" : ""}.`);
