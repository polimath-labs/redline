# CLI

GitHub Actions runs the `redline.mjs` Node.js bundle. For `/redline review` in pull request comments, see [comment-commands.md](comment-commands.md).

## Bundle CLI

Build `dist/redline.mjs` locally with `bun run build`, then run any subcommand with Node.js 22.5 or later:

```bash
node dist/redline.mjs <resolve|collect|setup|review|publish>
```

### Subcommands

| Command | Reads | Writes | Purpose |
| --- | --- | --- | --- |
| `resolve` | `GITHUB_EVENT_PATH`, GitHub API | `REDLINE_DIR/state/trigger.json`, `GITHUB_OUTPUT` | Validates the event, permissions, and PR state. |
| `collect` | `REDLINE_DIR/state/trigger.json`, git, GitHub API | `REDLINE_DIR/state/context.json`, `REDLINE_DIR/input/*`, `GITHUB_OUTPUT` | Builds diffs, stack info, open findings, and base-branch rules. |
| `setup` | `REDLINE_SETUP`, `SANDBOX_IMAGE` | `/repo`, `REDLINE_DIR/home` | Runs the optional setup script inside the sandbox Docker image. |
| `review` | `REDLINE_DIR/state/context.json`, `REDLINE_DIR/input/*`, `REDLINE_DIR/home` | `REDLINE_DIR/state/review.json`, `GITHUB_STEP_SUMMARY` | Runs the review agent and validates `submit_review`. |
| `publish` | `REDLINE_DIR/state/context.json`, `REDLINE_DIR/state/review.json` | GitHub PR review, resolved threads, `GITHUB_STEP_SUMMARY` | Posts findings, resolves fixed threads, and enforces `fail_on`. |

### Environment variables

| Variable | Used by | Default | Purpose |
| --- | --- | --- | --- |
| `REDLINE_DIR` | all | `$RUNNER_TEMP/redline`, or OS temp | Root folder holding `state/`, `input/`, and `home/`. |
| `GITHUB_REPOSITORY` | `resolve`, `collect` | required in CI | Target `owner/repo`. |
| `GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH` | `resolve` | required in CI | GitHub Actions event name and payload file. |
| `GITHUB_RUN_ATTEMPT` | `resolve` | set by GitHub Actions | On the first attempt, `resolve` reads the pull request from the event. A re-run asks the GitHub API. |
| `GH_TOKEN` | `resolve`, `collect`, `publish` | required in CI | Token for `gh api`, unset during `setup` and `review`. |
| `FAIL_ON` | `collect` | `high` | Merge risk threshold: `high`, `medium`, or `never`. |
| `MODEL` | `review` | required | Model in `provider/model` format. |
| `TIMEOUT` | `review` | `15` | Review timeout in minutes (`1` to `60`). Overridden per run by `/redline review --timeout=<1-60>`. |
| `REDLINE_SETUP` | `setup`, `review` | empty | Shell command to run inside the sandbox before `review`. |
| `SANDBOX_IMAGE` | `setup`, `review` | empty | Docker image for the opt-in networkless read-only `shell` tool. Use `default` for `ghcr.io/polimath-labs/redline-sandbox` (automatic when `REDLINE_SETUP` is set). |
| Provider key, such as `OPENCODE_API_KEY` | `review` | required for chosen provider | Direct provider credential. See [models.md](models.md). |
