import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { api, command, commentSchema, ghApi, inputDir, log, main, output, pages, pullSchema, stateDir } from "./github";
import { marker, readJson, runSchema, triggerSchema } from "./schema";

const lockfiles = [":(exclude)bun.lock", ":(exclude)package-lock.json", ":(exclude)yarn.lock", ":(exclude)pnpm-lock.yaml"];

function git(args: string[]) {
  return command("git", ["-c", "core.quotePath=false", ...args]);
}

// Closed threads keep Redline from reopening dismissed findings.
const threadSchema = Schema.Struct({
  id: Schema.String,
  isResolved: Schema.Boolean,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
  comments: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        databaseId: Schema.Number,
        url: Schema.String,
        body: Schema.String,
        createdAt: Schema.String,
        authorAssociation: Schema.String,
        author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
      }),
    ),
  }),
});
const threadsQuery = `query($owner: String!, $repo: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { reviewThreads(first: 100, after: $endCursor) {
    pageInfo { hasNextPage endCursor }
    nodes { id isResolved path line comments(first: 100) { nodes { databaseId url body createdAt authorAssociation author { login } } } }
  } } }
}`;
const heading = /^\*\*(High|Medium|Low) · (.+)\*\*$/m;

const openPullSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  head: Schema.Struct({ ref: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
});

function stackContext(open: (typeof openPullSchema.Type)[], currentPr: number, headRef: string | undefined, baseRef: string) {
  if (!headRef) return undefined;
  const byHead = new Map(open.map((item) => [item.head.ref, item]));
  const byBase = new Map<string, (typeof openPullSchema.Type)[]>();
  for (const item of open) {
    const list = byBase.get(item.base.ref) ?? [];
    list.push(item);
    byBase.set(item.base.ref, list);
  }

  const down: (typeof openPullSchema.Type)[] = [];
  const seen = new Set<number>([currentPr]);
  let cursor = baseRef;
  while (true) {
    const parent = byHead.get(cursor);
    if (!parent || seen.has(parent.number)) break;
    seen.add(parent.number);
    down.unshift(parent);
    cursor = parent.base.ref;
  }

  const up: (typeof openPullSchema.Type)[] = [];
  const queue = [...(byBase.get(headRef) ?? [])];
  while (queue.length > 0) {
    const child = queue.shift();
    if (!child || seen.has(child.number)) continue;
    seen.add(child.number);
    up.push(child);
    queue.push(...(byBase.get(child.head.ref) ?? []));
  }

  if (down.length === 0 && up.length === 0) return undefined;
  const self = open.find((item) => item.number === currentPr);
  const entry = (item: typeof openPullSchema.Type) => ({
    number: item.number,
    title: item.title,
    headRef: item.head.ref,
    baseRef: item.base.ref,
    current: item.number === currentPr,
  });
  return [
    ...down.map(entry),
    ...(self ? [entry(self)] : [{ number: currentPr, title: "", headRef, baseRef, current: true }]),
    ...up.map(entry),
  ];
}

function patchId(diff: string) {
  if (!diff.trim()) return "";
  return command("git", ["patch-id", "--stable"], diff).trim().split(/\s+/)[0] ?? "";
}

type FindingThread = {
  id: number;
  thread: string;
  severity: "high" | "medium" | "low";
  title: string;
  problem: string;
  path: string;
  line: number | null;
  url: string;
  replies: Array<{ author: string; association: string; at: string; body: string }>;
};

async function reviewThreads(repository: string, pr: number) {
  const [owner, repo] = repository.split("/");
  const lines = await ghApi([
    "graphql",
    "--paginate",
    "--jq",
    ".data.repository.pullRequest.reviewThreads.nodes[]",
    "-f",
    `query=${threadsQuery}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `repo=${repo}`,
    "-F",
    `pr=${pr}`,
  ]);
  const open: FindingThread[] = [];
  const closed: FindingThread[] = [];
  const redlineCommentIds = new Set<number>();
  const resolvedCommentIds = new Set<number>();

  for (const line of lines.split("\n").filter(Boolean)) {
    const thread = Schema.decodeUnknownSync(threadSchema)(JSON.parse(line));
    const first = thread.comments.nodes[0];
    const bot = first?.author?.login === "github-actions" || first?.author?.login === "github-actions[bot]";
    const match = bot && first?.body.startsWith(marker) ? heading.exec(first.body) : null;
    if (first && match?.[1] && match[2]) {
      for (const comment of thread.comments.nodes) redlineCommentIds.add(comment.databaseId);
      const item: FindingThread = {
        id: first.databaseId,
        thread: thread.id,
        severity: match[1].toLowerCase() as "high" | "medium" | "low",
        title: match[2],
        problem: first.body.slice(match.index + match[0].length).trim(),
        path: thread.path,
        line: thread.line,
        url: first.url,
        replies: thread.comments.nodes.slice(1).map((comment) => ({
          author: comment.author?.login ?? "unknown",
          association: comment.authorAssociation,
          at: comment.createdAt,
          body: comment.body,
        })),
      };
      (thread.isResolved ? closed : open).push(item);
    } else if (thread.isResolved) {
      for (const comment of thread.comments.nodes) resolvedCommentIds.add(comment.databaseId);
    }
  }
  return { open, closed, redlineCommentIds, resolvedCommentIds };
}

// A regular file from the base branch, so a pull request can't change the rules it's reviewed against.
// Symlinks are skipped: git show would return the link's target path, not the file.
function fromBase(base: string, path: string) {
  const entry = git(["ls-tree", base, "--", path]).trim();
  return /^100\d{3} blob /.test(entry) ? git(["show", `${base}:${path}`]) : undefined;
}

function isAncestor(ancestor: string, head: string) {
  try {
    git(["merge-base", "--is-ancestor", ancestor, head]);
    return true;
  } catch {
    return false;
  }
}

function writeJson(dir: string, name: string, value: unknown) {
  writeFileSync(join(dir, name), JSON.stringify(value, null, 2));
}

function addedLines(diff: string) {
  const added: Record<string, number[]> = {};
  let lines: number[] = [];
  let line = 0;
  let header = false;
  for (const entry of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(entry);
    if (entry.startsWith("diff --git ")) header = true;
    else if (header && entry.startsWith("+++ ")) {
      lines = [];
      if (entry.startsWith("+++ b/")) added[entry.slice(6).replace(/\t$/, "")] = lines;
    } else if (hunk) {
      header = false;
      line = Number(hunk[1]);
    } else if (header) continue;
    else if (entry.startsWith("+")) lines.push(line++);
    else if (entry.startsWith(" ")) line++;
  }
  return added;
}

main(async () => {
  const trigger = readJson(join(stateDir, "trigger.json"), triggerSchema);
  const run = Schema.decodeUnknownSync(runSchema)({
    repository: process.env.GITHUB_REPOSITORY,
    pr: trigger.pr,
    head: trigger.head,
    base: trigger.base,
    maxFindings: Number(process.env.MAX_FINDINGS),
    failOn: process.env.FAIL_ON,
  });
  const endpoint = `repos/${run.repository}/pulls/${run.pr}`;
  const [pull, reviews, threads, issueComments, inlineComments, openPulls] = await Promise.all([
    api([endpoint], pullSchema),
    pages(`${endpoint}/reviews?per_page=100`, commentSchema),
    reviewThreads(run.repository, run.pr),
    pages(`repos/${run.repository}/issues/${run.pr}/comments?per_page=100`, commentSchema),
    pages(`${endpoint}/comments?per_page=100`, commentSchema),
    // The stack is extra context, so a failed lookup doesn't stop the review.
    pages(`repos/${run.repository}/pulls?state=open&per_page=100`, openPullSchema).catch(() => []),
  ]);

  // The checkpoint is the commit Redline's last posted review covered. Only the workflow's own reviews count.
  const last = reviews.findLast((review) => review.user?.login === "github-actions[bot]" && review.body?.startsWith(marker) && review.commit_id);
  const since = last?.commit_id ?? undefined;
  const lastBase = /<!-- redline:base (\S+) -->/.exec(last?.body ?? "")?.[1];
  const lastPatch = /<!-- redline:patch ([a-f0-9]{40}) -->/.exec(last?.body ?? "")?.[1];
  const mergeBase = git(["merge-base", run.base, run.head]).trim();
  const diffWith = (start: string, ...flags: string[]) =>
    git(["diff", "--no-ext-diff", "--no-textconv", "--find-renames", ...flags, start, run.head, "--", ".", ...lockfiles]);
  const prDiff = diffWith(mergeBase);
  const currentPatch = patchId(prDiff);
  const plan = (): { mode: "full" | "incremental" | "revisit" | "skip"; reason: string } => {
    if (trigger.full) return { mode: "full", reason: "Full review requested." };
    if (!since) return { mode: "full", reason: "First review of this pull request." };
    if (lastBase !== encodeURIComponent(trigger.baseRef)) return { mode: "full", reason: "The base branch changed since the last review." };
    if (since === run.head) {
      return trigger.manual
        ? { mode: "revisit", reason: "Requested again with no new commits." }
        : { mode: "skip", reason: `No new commits since the review of ${since.slice(0, 7)}.` };
    }
    const patchUnchanged = Boolean(lastPatch && currentPatch && lastPatch === currentPatch);
    if (!isAncestor(since, run.head)) {
      if (!trigger.manual && patchUnchanged) {
        return { mode: "skip", reason: `Rebased since ${since.slice(0, 7)} with no patch changes.` };
      }
      return { mode: "full", reason: `The last reviewed commit ${since.slice(0, 7)} is no longer in this branch.` };
    }
    if (git(["merge-base", run.base, since]).trim() !== mergeBase) {
      if (!trigger.manual && patchUnchanged) {
        return { mode: "skip", reason: "Merged the base branch with no patch changes." };
      }
      return { mode: "full", reason: "The branch merged in new commits from the base branch." };
    }
    return { mode: "incremental", reason: `Changes since ${since.slice(0, 7)}.` };
  };
  const { mode, reason } = plan();
  if (mode === "skip") {
    log(`${reason} Comment \`/redline review\` to review it again.`);
    output("review", "false");
    return;
  }

  const from = mode === "incremental" && since ? since : mergeBase;
  const files = git(["diff", "--name-only", "-z", "--find-renames", from, run.head]).split("\0").filter(Boolean);
  const diff = from === mergeBase ? prDiff : diffWith(from);
  if (files.length > 200 || diff.length > 300_000) {
    throw new Error("PR too large to review: split PRs over 200 files or 300,000 diff characters.");
  }
  const relevant = (item: typeof commentSchema.Type) =>
    Boolean(item.body) && item.user?.type === "User" && !(item.id !== undefined && threads.redlineCommentIds.has(item.id));
  const entry = (kind: string) => (item: typeof commentSchema.Type) => ({
    kind,
    author: item.user?.login,
    association: item.author_association,
    at: item.created_at ?? item.submitted_at,
    path: item.path,
    line: item.line,
    ...(item.id !== undefined && threads.resolvedCommentIds.has(item.id) ? { resolved: true } : {}),
    body: item.body,
  });
  const conversation = [
    ...issueComments.filter(relevant).map(entry("comment")),
    ...reviews.filter(relevant).map(entry("review")),
    ...inlineComments.filter(relevant).map(entry("inline")),
  ].toSorted((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  const previous = threads.open.map(({ id, thread, severity, title, path, line, url }) => ({ id, thread, severity, title, path, line, url }));
  const stack = stackContext(openPulls, run.pr, pull.head.ref, trigger.baseRef);

  rmSync(inputDir, { recursive: true, force: true });
  mkdirSync(inputDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(inputDir, "diff.patch"), diff);
  if (prDiff !== diff) writeFileSync(join(inputDir, "pr.patch"), prDiff);
  if (trigger.instructions) writeFileSync(join(inputDir, "request.md"), trigger.instructions);
  writeJson(stateDir, "context.json", {
    ...run,
    mode,
    since: mode === "incremental" ? since : null,
    baseRef: trigger.baseRef,
    patchId: currentPatch || undefined,
    previous,
    addedLines: addedLines(prDiff),
  });
  const toPromptFinding = ({ id, severity, title, problem, path, line, replies }: FindingThread) => ({
    id,
    severity,
    title,
    problem,
    path,
    line,
    replies,
  });
  writeJson(inputDir, "pr.json", {
    title: pull.title,
    description: pull.body,
    review: { mode, reason, since: mode === "incremental" ? since : null, mergeBase },
    ...(stack ? { stack } : {}),
    files,
    previousFindings: threads.open.map(toPromptFinding),
    closedFindings: threads.closed.map(toPromptFinding),
    conversation,
  });
  const instructions = fromBase(run.base, ".github/redline/instructions.md");
  if (instructions) writeFileSync(join(inputDir, "instructions.md"), instructions);
  else log("No .github/redline/instructions.md on the base branch. Using the default review.");
  // Read from the base branch so a pull request cannot change the project guide it is reviewed against.
  const guide = ["AGENTS.md", "CLAUDE.md"].map((name) => ({ name, text: fromBase(run.base, name) })).find((file) => file.text);
  if (guide?.text) {
    writeFileSync(join(inputDir, "project.md"), guide.text);
    log(`Using ${guide.name} from the base branch as project context.`);
  }
  output("review", "true");
  log(
    `Prepared ${mode} review of PR #${run.pr} at ${run.head}. ${reason} ${files.length} changed files, ${previous.length} open findings, ${threads.closed.length} closed findings, ${conversation.length} discussion entries.`,
  );
});
