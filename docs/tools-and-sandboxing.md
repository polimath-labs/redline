# Tools and sandboxing

The reviewer works through these tools:

| Tool | Available | What it does |
| --- | --- | --- |
| `read`, `glob`, `grep` | Always | Read and search the repository and `/review/` inputs |
| `bash` | Only when `sandbox_image` is set and Docker starts | Runs shell commands in a networkless, read-only container |
| `submit_review` | Always | Submits the review. From 13 minutes on, it is the only tool left |

## Install dependencies with `setup`

`setup` is off by default. Pass a shell command in your workflow to install repository dependencies before the review starts. Pair it with `sandbox_image`, so the reviewer can search installed packages and run offline checks.

```yaml
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          # Or write the model here, such as opencode-go/deepseek-v4.1-flash.
          model: ${{ vars.REDLINE_MODEL }}
          setup: npm ci --ignore-scripts
```

How `setup` runs:

- Redline runs `setup` after `collect` and before `review`. When a run is skipped, such as a draft, a fork, or a no-op rebase, `setup` does not run.
- Redline reads `setup` from the pull request's workflow file. Fork PRs can change it, but GitHub gives them no secrets and Redline skips them.
- Redline strips `GITHUB_TOKEN`, `GH_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, and all provider API keys before running `setup`.
- Pass flags that disable package lifecycle scripts, such as `--ignore-scripts`, so untrusted lockfile changes cannot run postinstall hooks.

### Setup examples

Bun:

```yaml
      - uses: oven-sh/setup-bun@v2
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          # Or write the model here, such as opencode-go/deepseek-v4.1-flash.
          model: ${{ vars.REDLINE_MODEL }}
          setup: bun install --frozen-lockfile --ignore-scripts
          sandbox_image: oven/bun:1
```

Python with `uv`:

```yaml
      - uses: astral-sh/setup-uv@v6
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          # Or write the model here, such as opencode-go/deepseek-v4.1-flash.
          model: ${{ vars.REDLINE_MODEL }}
          setup: uv sync --frozen --no-install-project
          sandbox_image: python:3.13-slim
```

## Run offline commands with `sandbox_image`

The `bash` tool is off by default. To enable it, set `sandbox_image` to a Docker image that contains the tools the reviewer needs:

```yaml
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          # Or write the model here, such as opencode-go/deepseek-v4.1-flash.
          model: ${{ vars.REDLINE_MODEL }}
          sandbox_image: node:24-bookworm
```

When `sandbox_image` is set, Redline starts one Docker container for the review session and runs each `bash` call with `docker exec`.

```text
Docker container             --network=none, --read-only, runner uid:gid
├── /repo                    repository checkout, read-only
├── /review                  review inputs, read-only
└── /tmp                     256 MiB tmpfs, the only writable path
```

- `--network=none` blocks all inbound and outbound network traffic.
- `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, and `--user` set to the runner's own uid and gid lock down the container. Only a 256 MiB tmpfs at `/tmp` is writable.
- Docker limits the container to 1 GiB RAM, 2 CPUs, and 128 PIDs. Commands time out after 30s by default, cap at 60s, and truncate output at 32 KiB.
- The repository mounts read-only at `/repo`, and the review inputs mount read-only at `/review`.
- Private state files in `$RUNNER_TEMP/redline/state/` never enter the container. No tokens or API keys enter its environment.

If Docker is unavailable or fails to start on the runner, Redline logs a notice and reviews with `read`, `glob`, and `grep` only.

### When `bash` is available

| Condition | Result |
| --- | --- |
| `sandbox_image` is empty (the default) | No `bash` |
| `docker info` fails within 10s, such as on GitHub-hosted macOS runners | No `bash`, Redline logs a notice |
| `docker run`, including the image pull, takes over 120s or fails | No `bash`, Redline logs a notice |
| The container starts | `bash` is available |
| The review reaches 13 minutes | Redline removes `bash`, only `submit_review` stays |

### What the container sees

| Runner | Container | Access |
| --- | --- | --- |
| `$GITHUB_WORKSPACE`, the pull request head checkout | `/repo`, the working directory | Read-only |
| `$RUNNER_TEMP/redline/input/` | `/review` | Read-only |
| Nothing | `/tmp`, also `HOME` and `TMPDIR` | 256 MiB writable tmpfs |
| `$RUNNER_TEMP/redline/state/` | Not mounted | None |
| Runner environment, tokens and API keys | Not passed | None |

Packages that `setup` installs into the checkout, such as `node_modules/`, appear read-only under `/repo`. `setup` runs on the runner's toolchain, and `bash` runs on the image's. Native modules can break when the two differ, such as Node 22 on the runner and `node:24` in the image.

On a self-hosted runner that runs as root, the container also runs as root. It still has no network, no capabilities and a read-only filesystem.

### Choose an image

- `node:24-bookworm` ships `git`, `node`, `npm`, `python3`, `grep`, `awk`, `sed`, and `find`.
- `oven/bun:1` fits Bun projects paired with `setup: bun install --frozen-lockfile --ignore-scripts`. Pick an image with `git` if you want `git log` and `git blame`.
- `python:3.13-slim` fits Python projects paired with `uv sync`.
- Leave `sandbox_image` empty if you want fast reviews without container pull time.
