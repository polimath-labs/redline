# Architecture and security

How Redline runs a review on your runner, where it keeps its files, and what each step can reach.

```mermaid
flowchart LR
  E["Pull request event<br>or /redline review"] --> R[resolve]
  R -->|draft, closed, fork,<br>no write access| X((skip))
  R --> C[collect]
  C -->|no new commits,<br>no-op rebase| X
  C --> S["setup<br>(optional)"]
  C -.-> V
  S --> V[review]
  V --> P[publish]
  P --> G["Review and inline<br>comments on the PR"]
```

## Pipeline

Redline runs five subcommands from one Node.js bundle, `redline.mjs`:

1. `resolve` checks the GitHub event, skips drafts, forks, closed PRs, and unauthorized comments, reacts to `/redline review` commands, and writes `state/trigger.json`.
2. `collect` builds the full or incremental diff and skips no-op rebases. It gathers unresolved bot threads, stacked PRs, and base-branch rules, then writes `input/*` and `state/context.json`.
3. `setup` runs the optional `setup` command inside the sandbox Docker image with writable `/repo` and `/home/redline`. See [tools-and-sandboxing.md](tools-and-sandboxing.md#install-tools-and-dependencies-with-setup).
4. `review` runs the Vercel AI SDK review loop with `read`, `glob`, `grep`, optional sandboxed `shell`, and `submit_review`. It sends reminder messages at 10 minutes (or step 100) to wrap up and at 13 minutes (or step 112) to submit. Runs abort at 15 minutes or 120 steps.
5. `publish` validates `state/review.json`, posts the review and inline comments, and resolves fixed threads. It fails the check when merge risk meets or exceeds `fail_on`.

## Artifact layout

All generated files live outside the repository checkout under `$RUNNER_TEMP/redline`, which Redline reads from `REDLINE_DIR`:

```text
$RUNNER_TEMP/redline/        REDLINE_DIR
├── state/                   private to workflow steps, agent tools never see it
│   ├── trigger.json         resolve writes
│   ├── context.json         collect writes
│   └── review.json          review writes, publish reads
├── home/                    setup writes tools and caches here, review mounts it read-only at /home/redline
└── input/                   collect writes, agent tools read it at /review/
    ├── pr.json
    ├── diff.patch
    ├── pr.patch
    ├── project.md
    ├── instructions.md
    └── request.md

$GITHUB_WORKSPACE/           pull request head checkout, agent tools read it at /repo
```

Keeping generated files outside `$GITHUB_WORKSPACE` leaves `git status` clean and stops agent tools from reading or overwriting internal state.

## Stacked PRs and rebase skipping

- Every posted review includes `<!-- redline:base <ref> -->` and `<!-- redline:patch <patch-id> -->`, computed with `git patch-id --stable`.
- On an automatic run after a rebase or base-branch merge, `collect` compares the normalized patch to the last review. If it matches, `collect` skips the LLM run. Manual `/redline review` requests still run.
- When open PRs chain through `head.ref` and `base.ref`, `collect` writes the ordered chain into `pr.json` under `stack`.

## Security boundaries

- Rules, `AGENTS.md` and `CLAUDE.md` come from the base branch, never from the PR head.
- The workflow file comes from the PR. Fork PRs can change it, but GitHub gives them no secrets and Redline skips them.
- Untrusted PR text never enters a shell command or step output. Redline passes it through files or data-only environment variables.
- `setup` runs inside the sandbox container with `GITHUB_TOKEN`, `GH_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, and all provider keys removed from its environment.
- `review` runs with GitHub tokens removed from its environment, read-only tools by default, and an optional networkless read-only Docker container for `shell`.
- Fork PRs are skipped so untrusted branches cannot prompt-inject the model into leaking your API key.

## Release distribution

- `dist/` is gitignored and never committed.
- A push to `main` that changes `src/`, `action.yml`, `package.json`, or `bun.lock` runs the `edge` job in `.github/workflows/release.yml`. It builds `dist/redline.mjs` and updates the rolling `edge` tag and prerelease (`polimath-labs/redline@edge`). Docs changes alone don't build.
- Cuts to `latest` are manual via `workflow_dispatch` on `.github/workflows/release.yml` (`minor` or `patch`). For a major release, bump `package.json` manually first: if `package.json` is already set above the latest `v*.*.*` tag, the workflow ships that version as-is. Otherwise it bumps `package.json` and commits `Release vX.Y.Z` to `main`. It then creates `vX.Y.Z` if it doesn't exist, uploads `dist/redline.mjs` and `dist/checksums.txt`, creates the release, and moves `latest`.
- GitHub writes release notes from the titles of pull requests merged since the last `vX.Y.Z` tag.
- `action.yml` downloads and sha256-verifies `redline.mjs` from `edge` (when referenced as `@edge`) or `v<version>` (cached by version) and runs it on the runner's Node.js. When a local `dist/redline.mjs` exists in the action checkout, `action.yml` uses it directly.
