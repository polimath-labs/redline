<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/redline-wordmark-dark.svg">
  <img src="brand/redline-wordmark-light.svg" alt="Redline" height="72">
</picture>

<p>AI code review that runs in your CI, with your model and your key.</p>

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![By Polimath Labs](https://img.shields.io/badge/by-Polimath%20Labs-D90036.svg)](https://polimath.dev/)

</div>

---

Redline runs an AI review agent on your CI runners. We collect no data. Your code only goes to the AI model provider you pick.

Each review posts one comment on the pull request with:

- A merge risk of `low`, `medium`, or `high`, and what to do before merging.
- An inline comment on each finding, anchored to the changed line, with the smallest fix the evidence supports.
- A short list of what changed, what the agent traced, and anything it didn't get to.

A clean pull request gets "Good to merge" and no findings.

## Setup

1. Add your provider's key as a repository secret under Settings > Secrets and variables > Actions. Supported providers are in [Models and keys](docs/models.md).
2. On the Variables tab of the same page, set `REDLINE_MODEL` to your model, such as `opencode-go/deepseek-v4.1-flash`.
3. Add the workflow below in `.github/workflows/redline.yml`:

```yaml
name: redline

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, closed]

permissions:
  contents: write
  pull-requests: write

jobs:
  review:
    # A push cancels the running review of the same pull request.
    concurrency:
      group: redline-${{ github.event.pull_request.number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    steps:
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          # Or write the model here, such as opencode-go/deepseek-v4.1-flash.
          model: ${{ vars.REDLINE_MODEL }}
```

You can now open a pull request, and `github-actions[bot]` posts the review a few minutes later. The workflow needs `pull-requests: write` to post reviews, and `contents: write` to check out the code and resolve fixed review threads (use `contents: read` if you prefer to resolve threads yourself).

Redline runs on any Linux or macOS runner with Node.js, including GitHub-hosted `ubuntu-latest` and `ubuntu-24.04-arm`, Blacksmith, Depot, and self-hosted runners.

### Team rules

Put the rules you want enforced in `.github/redline/instructions.md`:

```md
- Every database query must filter by organization.
- Money is stored in cents. Flag any float math on amounts.
- We don't log request bodies.
```

Redline reads this file from the base branch, so a pull request can't rewrite the rules it's reviewed against. Redline ignores symlinks.

The agent explores the rest of your repository itself, and can open files like `AGENTS.md` when it needs them. It treats them as context, never as rules to enforce.

### Models and keys

Redline has no default model. Set `model` in `provider/model` format and pass that provider's key:

```yaml
      - uses: polimath-labs/redline@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          model: anthropic/claude-opus-5-5
```

Each provider reads its usual environment variable. Pick a model that supports tool calls, since the agent reads files and submits its review through tools.

See [Models and keys](docs/models.md) for every provider, custom OpenAI-compatible endpoints, and switching models with a repository variable.

We recommend using Redline with its own key and with a spending limit. Each review is one agent session, capped at 15 minutes by default (configurable with `timeout`, or disabled on `/redline review`).

## Review status

Every review gives the pull request a merge risk:

| Risk     | Headline                        | Means                                                                        |
| -------- | ------------------------------- | ---------------------------------------------------------------------------- |
| `low`    | Good to merge                   | The review covered every change and found nothing high or medium.            |
| `medium` | Needs a decision before merging | A person should decide. A medium risk level finding or an incomplete review lands here. |
| `high`   | Don't merge yet                 | A high finding, new or still open, needs fixing first.                       |

A high risk fails the run after the review posts, so the pull request shows a failed check. Set `fail_on` to change that:

```yaml
        with:
          fail_on: medium
```

`medium` fails on medium or high, and `never` keeps reviews advisory. To block merging on a failed review, make the `review` check from the `redline` workflow required in branch protection.

## Inputs

| Input           | Default                     | Description                                                                                        |
| --------------- | --------------------------- | -------------------------------------------------------------------------------------------------- |
| `model`         | required                    | Model in `provider/model` format.                                                                  |
| `fail_on`       | `high`                      | Fail the run at this merge risk or above: `high`, `medium` or `never`.                             |
| `timeout`       | `15`                        | Review timeout in minutes (`1` to `1440`), or `off` to disable it. Manual `/redline review` runs have no timeout. |
| `setup`         | empty                       | Shell command that installs tools and dependencies inside the sandbox before the review.            |
| `sandbox_image` | empty                       | Docker image for the networkless read-only `shell` tool. Defaults to Redline's image when `setup` is set. |

`setup` and `sandbox_image` are off by default. Learn more:

- [Workflow examples](examples/)
- [Models and keys](docs/models.md)
- [How reviews work](docs/how-reviews-work.md)
- [Comment commands](docs/comment-commands.md)
- [Shell and sandboxes](docs/tools-and-sandboxing.md)
- [CLI](docs/cli.md)
- [Architecture and security](docs/architecture.md)

## Request a review

Anyone with write, maintain or admin access can ask for another review in a pull request comment:

```text
/redline review
/redline review Check the timeout handling again.
/redline review --full
/redline review --full Focus on the migration.
```

The command must start the comment. Text after it adds focus to the review on top of your team rules, and never replaces them. Redline reacts with 👀 when it accepts the command, and with 😕 when it declines one, such as on a draft. Comments from anyone else are ignored and cost nothing.

- With new commits, Redline reviews what changed since its last review.
- With no new commits, it looks at the pull request again with your instructions and its earlier findings.
- `--full` reviews the whole pull request, ignoring the last review.

Commands need the `issue_comment` trigger. [Comment commands](docs/comment-commands.md) shows the workflow. Edited comments don't count. Run the workflow from your default branch. Fork, draft, and closed pull requests are skipped, the same as for automatic reviews.

## When it runs

- The first review covers the whole pull request. After that, each push reviews only the commits since the last posted review. The agent can still read any file it needs.
- Redline falls back to a full review when the branch was rebased or force-pushed, merged the base branch in, or changed its base branch. If a rebase or base merge left the PR's patch unchanged, Redline skips the redundant review automatically.
- Every push starts a review and cancels the one in progress. Closing the pull request cancels it too. A requested review waits for the running one to finish.
- A review only counts once it posts. A failed or cancelled run leaves its commits for the next one, and so do commits pushed while a review runs.
- Once a review posts, reopening the pull request or re-running the job with no new commits doesn't start another one. Use `/redline review` to get one.
- Each finding is an inline comment thread. Later reviews recheck the unresolved ones, and resolve a thread once its finding is fixed. Resolve a thread yourself to dismiss a finding.
- Unresolved findings count toward the merge risk, and so do pull request comments.
- Drafts wait until they're marked ready.
- The reviewer maps the changes, focuses on real code, and marks the review `[incomplete]` only if code that needed review went unread.

## Callouts 

- By default, the agent can only read and search files. If you set `sandbox_image` or `setup`, it can also run `shell` inside a networkless, read-only Docker container. It cannot edit the repository, access the network, or touch internal state files such as `context.json` and `review.json`.
- Reviews post with the workflow's own `GITHUB_TOKEN`, and the agent never sees it. Nothing calls our servers.
- Redline checks a commenter's access with the GitHub API before it runs. Their instructions reach the agent as a file and never run as a command.
- Redline picks up from the commit its last review covered. It only trusts reviews and threads posted by `github-actions[bot]`.
- Pull requests from forks are skipped. A stranger's pull request could hide instructions that trick the model into leaking your key.
