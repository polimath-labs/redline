# CLI and review commands

Redline has two command surfaces: the PR comment command for maintainers, and the `redline` CLI bundle that GitHub Actions runs.

## PR comment commands

Anyone with write, maintain, or admin access can trigger a review from a pull request comment. The command must appear at the very start of the comment.

```text
/redline review
/redline review Check the timeout handling again.
/redline review --full
/redline review --full Focus on the migration.
```

### Arguments and behavior

| Form | Behavior |
| --- | --- |
| `/redline review` | Reviews commits since the last posted review, or revisits the PR if there are no new commits. |
| `/redline review --full` | Ignores the last review checkpoint and reviews the whole PR against its base branch. |
| `/redline review [instructions]` | Adds focus text (up to 4,000 characters) to `/review/request.md`. Adds focus on top of team rules and never replaces them. |
| `/redline review --full [instructions]` | Runs a full review with the given focus instructions. |

Rules:
- Unknown flags (any text starting with `--` other than `--full`) are declined with a 😕 reaction.
- Accepted commands get a 👀 reaction. Declined commands (draft, closed, or fork PRs) get a 😕 reaction.
- Edited comments are ignored. Bot accounts and commenters without write access are ignored.

## Bundle CLI (`dist/redline.mjs`)

Build the bundle locally with `bun run build`, then run any subcommand with Node.js:

```bash
node dist/redline.mjs <resolve|collect|review|publish>
```

### Subcommands

| Command | Reads | Writes | Purpose |
| --- | --- | --- | --- |
| `resolve` | `GITHUB_EVENT_PATH`, GitHub API | `REDLINE_DIR/state/trigger.json`, `GITHUB_OUTPUT` | Validates event, permissions, and PR state. |
| `collect` | `REDLINE_DIR/state/trigger.json`, git, GitHub API | `REDLINE_DIR/state/context.json`, `REDLINE_DIR/input/*`, `GITHUB_OUTPUT` | Builds diffs, stack info, open findings, and base-branch rules. |
| `review` | `REDLINE_DIR/state/context.json`, `REDLINE_DIR/input/*` | `REDLINE_DIR/state/review.json`, `GITHUB_STEP_SUMMARY` | Runs the AI review agent and validates `submit_review`. |
| `publish` | `REDLINE_DIR/state/context.json`, `REDLINE_DIR/state/review.json` | GitHub PR review, resolved threads, `GITHUB_STEP_SUMMARY` | Posts findings, resolves fixed threads, enforces `fail_on`. |

### Environment variables

| Variable | Used by | Default | Purpose |
| --- | --- | --- | --- |
| `REDLINE_DIR` | all | `$RUNNER_TEMP/redline` (or OS temp) | Root folder holding `state/` and `input/`. |
| `GITHUB_REPOSITORY` | `resolve`, `collect` | required in CI | Target `owner/repo`. |
| `GITHUB_EVENT_NAME` / `GITHUB_EVENT_PATH` | `resolve` | required in CI | GitHub Actions event metadata and payload file. |
| `GH_TOKEN` | `resolve`, `collect`, `publish` | required in CI | Token for `gh api` (unset during `setup` and `review`). |
| `MAX_FINDINGS` | `collect` | `10` | Maximum new findings allowed in one review. |
| `FAIL_ON` | `collect` | `high` | Merge risk threshold (`high`, `medium`, or `never`). |
| `MODEL` | `review` | `opencode-go/glm-5.3-flash` | Model in `provider/model` format. |
| `SANDBOX_IMAGE` | `review` | `""` (disabled) | Docker image for the opt-in networkless read-only `bash` tool. |
| Provider key (for example `OPENCODE_API_KEY`) | `review` | required for chosen provider | Direct provider credential; see [architecture.md](architecture.md#providers-and-models). |
