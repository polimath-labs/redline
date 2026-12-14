# Setup scripts and sandboxed bash

By default, Redline skips dependency installation and gives the reviewer only read-only file tools (`read`, `glob`, `grep`). Both dependency installation (`setup`) and the Docker `bash` tool (`sandbox_image`) are opt-in.

## Install repo dependencies with `setup`

Pass `setup` in your default branch's workflow to install packages before the review starts. This lets the reviewer inspect installed type definitions (`node_modules/`, `.venv/`) or run offline checks.

```yaml
      - uses: polimath-labs/redline@v1
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          setup: npm ci --ignore-scripts
```

How `setup` runs:
- Redline runs `setup` after `collect` and right before `review`. When `resolve` or `collect` skips a run, such as a draft, a fork or a rebase with no new changes, nothing gets installed.
- Redline reads `setup` from your default branch's workflow file. A pull request can't modify the command.
- Redline strips `GITHUB_TOKEN`, `GH_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, and all provider API keys before running `setup`.
- Prefer flags that disable package lifecycle scripts (`--ignore-scripts` for npm, pnpm, or Bun) so untrusted PR lockfile changes don't execute postinstall hooks.

### Common examples

**Bun:**
```yaml
      - uses: oven-sh/setup-bun@v2
      - uses: polimath-labs/redline@v1
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          setup: bun install --frozen-lockfile --ignore-scripts
          sandbox_image: oven/bun:1
```

**Python (`uv`):**
```yaml
      - uses: astral-sh/setup-uv@v6
      - uses: polimath-labs/redline@v1
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          setup: uv sync --frozen --no-install-project
          sandbox_image: python:3.13-slim
```

## Enable the opt-in `bash` sandbox with `sandbox_image`

The `bash` tool is off by default (`sandbox_image: ""`). To enable it, pass any Docker image that contains the tools you want the reviewer to use:

```yaml
      - uses: polimath-labs/redline@v1
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          sandbox_image: node:24-bookworm
```

### How the sandbox isolates commands

When `sandbox_image` is set, Redline starts one persistent container for the review session and runs each `bash` call via `docker exec`:

- **No network:** `--network=none` blocks all outbound and inbound traffic.
- **Read-only filesystem:** `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, and non-root `--user`. Only `/tmp` (256 MiB tmpfs) is writable.
- **Resource limits:** 1 GiB RAM, 2 CPUs, 128 PIDs, 30s default command timeout (60s max), 32 KiB output cap.
- **Read-only mounts:** The checked-out repo mounts at `/repo:ro` and the PR input bundle mounts at `/review:ro`.
- **Hidden harness state:** `$RUNNER_TEMP/redline/state/` (`trigger.json`, `context.json`, `review.json`) is never mounted into the container, and no tokens or API keys enter its environment.

If Docker is unavailable on the runner, Redline logs a notice and continues with `read`, `glob`, and `grep` only.

### Choosing an image

- `node:24-bookworm` includes `git`, `node`, `npm`, `python3`, `grep`, `awk`, `sed`, and `find`.
- `oven/bun:1` fits Bun projects that also run `setup: bun install ...` (note: pair with an image that includes `git` if you want `git log` and `git blame`).
- Leave `sandbox_image` empty (the default) if you want fast reviews with zero container pull overhead.
