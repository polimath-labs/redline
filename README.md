<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/redline-wordmark-dark.svg">
  <img src="brand/redline-wordmark-light.svg" alt="Redline" height="72">
</picture>

<p>AI code review that runs in your CI, with your model and your key.</p>

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![By Polimath Labs](https://img.shields.io/badge/by-Polimath%20Labs-D90036.svg)](https://polimath.dev/)

</div>

---

Redline runs an AI review agent on your CI runners. We collect no data. Your code only goes to your model provider.

Each review posts a merge risk (`low`, `medium`, or `high`), inline comments on findings, and a short summary.

## Setup

1. Add your provider's key as a repository secret under Settings > Secrets and variables > Actions. See [Models and keys](docs/models.md).
2. Add a repository variable named `REDLINE_MODEL`, such as `opencode-go/deepseek-v4.1-flash`.
3. Add `.github/workflows/redline.yml`:

```yaml
name: redline

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, closed]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    concurrency:
      group: redline-${{ github.event.pull_request.number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    steps:
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          model: ${{ vars.REDLINE_MODEL }}
```

Runs on any Linux or macOS runner with Node.js 22.5 or later.

### Team rules

Put rules you want enforced in `.github/redline/instructions.md`:

```md
- Every database query must filter by organization.
- Money is stored in cents. Flag any float math on amounts.
- We don't log request bodies.
```

Redline reads this file from the base branch, so a pull request can't rewrite its own rules.

### Models and keys

Set `model` in `provider/model` format and pass that provider's key:

```yaml
      - uses: polimath-labs/redline@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          model: anthropic/claude-opus-5-5
```

Pick a model that supports tool calls. See [Models and keys](docs/models.md) for all providers and custom endpoints.

## Review status

| Risk     | Headline                        | Means                                                        |
| -------- | ------------------------------- | ------------------------------------------------------------ |
| `low`    | Good to merge                   | Covered every change and found nothing high or medium.       |
| `medium` | Needs a decision before merging | A medium finding or an incomplete review needs a look.       |
| `high`   | Don't merge yet                 | A high finding, new or still open, needs fixing first.       |

A `high` risk fails the check by default. Change it with `fail_on` (`high`, `medium`, or `never`), and make the `review` check required in branch protection to block merges.

## Inputs

| Input           | Default  | Description                                                                                                       |
| --------------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `model`         | required | Model in `provider/model` format.                                                                                 |
| `fail_on`       | `high`   | Fail the run at this merge risk or above: `high`, `medium`, or `never`.                                           |
| `timeout`       | `15`     | Review timeout in minutes (`1` to `60`).                                                                          |
| `setup`         | empty    | Shell command that installs tools and dependencies inside the sandbox before the review.                          |
| `sandbox_image` | empty    | Docker image for the networkless read-only `shell` tool. Use `default` for Redline's image (automatic with `setup`). |

## Request a review

Anyone with write access can start a pull request comment with `/redline review`:

```text
/redline review
/redline review Check the timeout handling again.
/redline review --full
/redline review --timeout=45
/redline review --full --timeout=60 Focus on the migration.
```

Requires the `issue_comment` trigger. See [Comment commands](docs/comment-commands.md).

## Docs

- [Workflow examples](examples/)
- [Models and keys](docs/models.md)
- [How reviews work](docs/how-reviews-work.md)
- [Comment commands](docs/comment-commands.md)
- [Shell and sandboxes](docs/tools-and-sandboxing.md)
- [CLI](docs/cli.md)
- [Architecture and security](docs/architecture.md)
