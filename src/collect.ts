import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { api, command, commentSchema, ghApi, inputDir, log, main, output, pages, pullSchema, stateDir } from "./github";
import { marker, readJson, runSchema, triggerSchema } from "./schema";

function git(args: string[]) {
  return command("git", ["-c", "core.quotePath=false", ...args]);
}

const threadCommentsSchema = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      databaseId: Schema.Number,
      url: Schema.String,
      body: Schema.String,
      createdAt: Schema.String,
      authorAssociation: Schema.String,
      author: Schema.NullOr(Schema.Struct({ __typename: Schema.String, login: Schema.String })),
    }),
  ),
});
// Closed threads keep Redline from reopening dismissed findings.
const threadSchema = Schema.Struct({
  id: Schema.String,
  isResolved: Schema.Boolean,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
  first: threadCommentsSchema,
  recent: threadCommentsSchema,
});
// The first comment identifies a Redline finding, even when a long thread pushes it out of the recent 100.
const threadsQuery = `query($owner: String!, $repo: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { reviewThreads(first: 100, after: $endCursor) {
    pageInfo { hasNextPage endCursor }
    nodes { id isResolved path line first: comments(first: 1) { ...comments } recent: comments(last: 100) { ...comments } }
  } } }
}
fragment comments on PullRequestReviewCommentConnection { nodes { databaseId url body createdAt authorAssociation author { __typename login } } }`;
const heading = /^\*\*(High|Medium|Low) · (.+)\*\*$/m;

const openPullsPageSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      pullRequests: Schema.Struct({
        pageInfo: Schema.Struct({
          hasNextPage: Schema.Boolean,
          endCursor: Schema.NullOr(Schema.String),
        }),
        nodes: Schema.Array(
          Schema.Struct({
            number: Schema.Number,
            title: Schema.String,
            headRefName: Schema.String,
            baseRefName: Schema.String,
          }),
        ),
      }),
    }),
  }),
});

const openPullsQuery = `query($owner: String!, $repo: String!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 100, after: $endCursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number title headRefName baseRefName }
    }
  }
}`;

type OpenPull = (typeof openPullsPageSchema.Type)["data"]["repository"]["pullRequests"]["nodes"][number];

// Cap pagination so stack lookup stays fast on repos with hundreds of open PRs.
async function openPullRequests(repository: string, maxPages = 5): Promise<OpenPull[]> {
  const [owner, repo] = repository.split("/");
  const pulls: OpenPull[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const args = ["graphql", "-f", `query=${openPullsQuery}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`];
    if (cursor) args.push("-f", `endCursor=${cursor}`);
    const response = await api(args, openPullsPageSchema);
    const connection = response.data.repository.pullRequests;
    pulls.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) break;
    cursor = connection.pageInfo.endCursor;
  }
  return pulls;
}

function stackContext(open: OpenPull[], currentPr: number, headRef: string | undefined, baseRef: string) {
  if (!headRef) return undefined;
  const byHead = new Map(open.map((item) => [item.headRefName, item]));
  const byBase = new Map<string, OpenPull[]>();
  for (const item of open) {
    const list = byBase.get(item.baseRefName) ?? [];
    list.push(item);
    byBase.set(item.baseRefName, list);
  }

  const down: OpenPull[] = [];
  const seen = new Set<number>([currentPr]);
  let cursor = baseRef;
  while (true) {
    const parent = byHead.get(cursor);
    if (!parent || seen.has(parent.number)) break;
    seen.add(parent.number);
    down.unshift(parent);
    cursor = parent.baseRefName;
  }

  const up: OpenPull[] = [];
  const queue = [...(byBase.get(headRef) ?? [])];
  while (queue.length > 0) {
    const child = queue.shift();
    if (!child || seen.has(child.number)) continue;
    seen.add(child.number);
    up.push(child);
    queue.push(...(byBase.get(child.headRefName) ?? []));
  }

  if (down.length === 0 && up.length === 0) return undefined;
  const self = open.find((item) => item.number === currentPr);
  const entry = (item: OpenPull) => ({
    number: item.number,
    title: item.title,
    headRef: item.headRefName,
    baseRef: item.baseRefName,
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

type Reply = { author: string; association: string; at: string; body: string };

type FindingThread = {
  id: number;
  thread: string;
  severity: "high" | "medium" | "low";
  title: string;
  problem: string;
  path: string;
  line: number | null;
  url: string;
  replies: Reply[];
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
  const inline: Array<Reply & { kind: string; path: string; line: number | null; resolved: boolean }> = [];

  for (const line of lines.split("\n").filter(Boolean)) {
    const thread = Schema.decodeUnknownSync(threadSchema)(JSON.parse(line));
    const first = thread.first.nodes[0];
    const toReply = (comment: (typeof thread.recent.nodes)[number]): Reply => ({
      author: comment.author?.login ?? "unknown",
      association: comment.authorAssociation,
      at: comment.createdAt,
      body: comment.body,
    });
    const bot = first?.author?.login === "github-actions" || first?.author?.login === "github-actions[bot]";
    const match = bot && first?.body.startsWith(marker) ? heading.exec(first.body) : null;
    if (first && match?.[1] && match[2]) {
      const item: FindingThread = {
        id: first.databaseId,
        thread: thread.id,
        severity: match[1].toLowerCase() as "high" | "medium" | "low",
        title: match[2],
        problem: first.body.slice(match.index + match[0].length).trim(),
        path: thread.path,
        line: thread.line,
        url: first.url,
        replies: thread.recent.nodes.filter((comment) => comment.databaseId !== first.databaseId).map(toReply),
      };
      (thread.isResolved ? closed : open).push(item);
    } else {
      const people = thread.recent.nodes.filter((comment) => comment.body && comment.author?.__typename === "User");
      inline.push(...people.map((comment) => ({ kind: "inline", path: thread.path, line: thread.line, resolved: thread.isResolved, ...toReply(comment) })));
    }
  }
  return { open, closed, inline };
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

function diffSummary(diff: string, paths: string[]) {
  if (!diff) return paths;
  const raw = diff.split("\n");
  const total = diff.endsWith("\n") ? raw.length - 1 : raw.length;
  const sections: Array<{ path: string; start: number; end: number; additions: number; deletions: number; binary: boolean }> = [];
  let current: (typeof sections)[number] | undefined;
  let header = false;

  for (let i = 0; i < total; i++) {
    const line = raw[i] ?? "";
    if (line.startsWith("diff --git ")) {
      if (current) current.end = i;
      const body = line.slice("diff --git ".length);
      const mid = Math.floor((body.length - 1) / 2);
      const fallback = body.startsWith("a/") && body.slice(mid, mid + 3) === " b/" ? body.slice(mid + 3) : body;
      current = { path: fallback, start: i + 1, end: total, additions: 0, deletions: 0, binary: false };
      sections.push(current);
      header = true;
      continue;
    }
    if (!current) continue;
    if (header) {
      if (line.startsWith("@@ ")) header = false;
      else if (line.startsWith("rename to ")) current.path = line.slice("rename to ".length);
      else if (line.startsWith("+++ b/")) current.path = line.slice(6).replace(/\t$/, "");
      else if (line.startsWith("Binary files ") || line === "GIT binary patch") current.binary = true;
      continue;
    }
    if (line.startsWith("+")) current.additions++;
    else if (line.startsWith("-")) current.deletions++;
  }

  return sections.map((section, index) => {
    const path = sections.length === paths.length ? (paths[index] ?? section.path) : section.path;
    const stats = section.binary ? "binary" : `+${section.additions} -${section.deletions}`;
    return `${path} (${stats}, diff lines ${section.start}-${section.end})`;
  });
}

function diffLines(diff: string) {
  const added: Record<string, number[]> = {};
  const deleted: Record<string, number[]> = {};
  let path = "";
  let oldLine = 0;
  let newLine = 0;
  let header = false;
  for (const entry of diff.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(entry);
    if (entry.startsWith("diff --git ")) {
      header = true;
      path = "";
    } else if (header && entry.startsWith("--- a/")) {
      // Keeps the base path for deleted files (whose +++ line is /dev/null).
      path = entry.slice(6).replace(/\t$/, "");
    } else if (header && entry.startsWith("+++ b/")) {
      path = entry.slice(6).replace(/\t$/, "");
    } else if (hunk) {
      header = false;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    } else if (header || !path) continue;
    else if (entry.startsWith("+")) (added[path] ??= []).push(newLine++);
    else if (entry.startsWith("-")) (deleted[path] ??= []).push(oldLine++);
    else if (entry.startsWith(" ")) {
      oldLine++;
      newLine++;
    }
  }
  return { added, deleted };
}

main(async () => {
  const trigger = readJson(join(stateDir, "trigger.json"), triggerSchema);
  const run = Schema.decodeUnknownSync(runSchema)({
    repository: process.env.GITHUB_REPOSITORY,
    pr: trigger.pr,
    head: trigger.head,
    base: trigger.base,
    failOn: process.env.FAIL_ON,
  });
  const endpoint = `repos/${run.repository}/pulls/${run.pr}`;
  const [pull, reviews, threads, issueComments, openPulls] = await Promise.all([
    api([endpoint], pullSchema),
    pages(`${endpoint}/reviews?per_page=100`, commentSchema),
    reviewThreads(run.repository, run.pr),
    pages(`repos/${run.repository}/issues/${run.pr}/comments?per_page=100`, commentSchema),
    // The stack is extra context, so a failed lookup doesn't stop the review.
    openPullRequests(run.repository).catch(() => []),
  ]);

  // Only complete workflow reviews advance the checkpoint; incomplete ones pass forward as context.
  const redlineReviews = reviews.filter(
    (review): review is typeof commentSchema.Type & { body: string; commit_id: string } =>
      review.user?.login === "github-actions[bot]" && Boolean(review.body?.startsWith(marker)) && Boolean(review.commit_id),
  );
  const isIncomplete = (body: string) => body.startsWith(`${marker}\n\n## [incomplete] `);
  const lastCompleteIndex = redlineReviews.findLastIndex((review) => !isIncomplete(review.body));
  const lastComplete = lastCompleteIndex >= 0 ? redlineReviews[lastCompleteIndex] : undefined;
  const latest = redlineReviews.at(-1);
  const incompleteList = redlineReviews.slice(lastCompleteIndex + 1);
  const since = lastComplete?.commit_id;
  const lastBase = /<!-- redline:base (\S+) -->/.exec(lastComplete?.body ?? "")?.[1];
  const lastPatch = /<!-- redline:patch ([a-f0-9]{40}) -->/.exec(lastComplete?.body ?? "")?.[1];
  const mergeBase = git(["merge-base", run.base, run.head]).trim();
  const diffWith = (start: string, ...flags: string[]) =>
    git(["diff", "--no-ext-diff", "--no-textconv", "--find-renames", ...flags, start, run.head]);
  const prDiff = diffWith(mergeBase);
  const currentPatch = patchId(prDiff);
  const plan = (): { mode: "full" | "incremental" | "revisit" | "skip"; reason: string } => {
    if (trigger.full) return { mode: "full", reason: "Full review requested." };
    // Avoid auto-looping when no new commits landed after an earlier review (complete or incomplete).
    if (!trigger.manual && latest?.commit_id === run.head) {
      return { mode: "skip", reason: `No new commits since the review of ${latest.commit_id.slice(0, 7)}.` };
    }
    if (!since) {
      return incompleteList.length > 0
        ? { mode: "full", reason: "Continuing from an incomplete review." }
        : { mode: "full", reason: "First review of this pull request." };
    }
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
    const suffix = incompleteList.length > 0 ? " (continuing from an incomplete review)" : "";
    return { mode: "incremental", reason: `Changes since ${since.slice(0, 7)}${suffix}.` };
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
  const { added, deleted } = diffLines(prDiff);
  const relevant = (item: typeof commentSchema.Type) => Boolean(item.body) && item.user?.type === "User";
  const entry = (kind: string) => (item: typeof commentSchema.Type) => ({
    kind,
    author: item.user?.login,
    association: item.author_association,
    at: item.created_at ?? item.submitted_at,
    body: item.body,
  });
  const conversation = [
    ...issueComments.filter(relevant).map(entry("comment")),
    ...reviews.filter(relevant).map(entry("review")),
    ...threads.inline,
  ].toSorted((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  const previous = threads.open.map(({ id, thread, severity, title, path, line, url }) => ({ id, thread, severity, title, path, line, url }));
  const stack = stackContext(openPulls, run.pr, pull.head.ref, trigger.baseRef);
  const incompleteReviews = !trigger.full
    ? incompleteList.map((review) => ({
        commit: review.commit_id,
        at: review.submitted_at ?? review.created_at ?? null,
        body: review.body.replaceAll(/<!--[\s\S]*?-->/g, "").trim(),
      }))
    : [];
  const lastIncomplete = incompleteReviews.at(-1);
  const changedSinceIncomplete =
    lastIncomplete && lastIncomplete.commit !== run.head && isAncestor(lastIncomplete.commit, run.head)
      ? git(["diff", "--name-only", "-z", "--find-renames", lastIncomplete.commit, run.head]).split("\0").filter(Boolean)
      : undefined;

  rmSync(inputDir, { recursive: true, force: true });
  mkdirSync(inputDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(inputDir, "diff.patch"), diff);
  if (prDiff !== diff) writeFileSync(join(inputDir, "pr.patch"), prDiff);
  if (trigger.instructions) writeFileSync(join(inputDir, "request.md"), trigger.instructions);
  writeJson(stateDir, "context.json", {
    ...run,
    mode,
    ...(trigger.timeout !== undefined ? { timeout: trigger.timeout } : {}),
    since: mode === "incremental" ? since : null,
    mergeBase,
    baseRef: trigger.baseRef,
    patchId: currentPatch || undefined,
    previous,
    addedLines: added,
    deletedLines: deleted,
  });
  const toPromptFinding = ({ severity, title, problem, path, line, url, replies }: FindingThread) => ({
    severity,
    title,
    problem,
    path,
    line,
    url,
    replies,
  });
  writeJson(inputDir, "pr.json", {
    title: pull.title,
    description: pull.body,
    review: { mode, reason, since: mode === "incremental" ? since : null, mergeBase },
    ...(stack ? { stack } : {}),
    ...(incompleteReviews.length > 0 ? { incompleteReviews } : {}),
    ...(changedSinceIncomplete ? { changedSinceIncomplete } : {}),
    files: diffSummary(diff, files),
    previousFindings: threads.open.map((finding) => ({ id: finding.id, ...toPromptFinding(finding) })),
    closedFindings: threads.closed.map(toPromptFinding),
    conversation,
  });
  const instructions = fromBase(run.base, ".github/redline/instructions.md");
  if (instructions) writeFileSync(join(inputDir, "instructions.md"), instructions);
  else log("No .github/redline/instructions.md on the base branch. Using the default review.");
  output("review", "true");
  log(
    `Prepared ${mode} review of PR #${run.pr} at ${run.head}. ${reason} ${files.length} changed files, ${previous.length} open findings, ${threads.closed.length} closed findings, ${conversation.length} discussion entries.`,
  );
});
