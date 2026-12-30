# Shell and sandboxes

The reviewer works through these tools:

| Tool | Available | What it does |
| --- | --- | --- |
| `read`, `glob`, `grep` | Always | Read and search the repository and `/review/` inputs |
| `shell` | When `sandbox_image` or `setup` is set and Docker starts | Runs shell commands in a networkless, read-only container |
| `submit_review` | Always | Submits the review. Redline sends wrap-up and submit reminders before `timeout` |

## When the sandbox turns on

The sandbox is off by default. Set `sandbox_image`, `setup`, or both to turn it on:

| `sandbox_image` | `setup` | Result |
| --- | --- | --- |
| empty | empty | Off. The agent uses `read`, `glob`, and `grep` only. |
| empty | set | On with `ghcr.io/polimath-labs/redline-sandbox`. `setup` runs inside it. |
| `default` | empty or set | On with `ghcr.io/polimath-labs/redline-sandbox`. |
| image name | empty or set | On with that image. |

## Official sandbox image

Redline publishes a lightweight multi-arch image (`amd64` and `arm64`) at `ghcr.io/polimath-labs/redline-sandbox`, built from [`sandbox/Dockerfile`](../sandbox/Dockerfile).

- Based on `debian:trixie-slim` for glibc compatibility with prebuilt binaries and Python wheels.
- Includes `git`, `python3`, `ripgrep` (`rg`), `jq`, `curl`, `ca-certificates`, `unzip`, and standard Unix tools.
- Defines user `redline` (UID `1001`) with home directory `/home/redline`.

To enable `shell` with no `setup` step, set `sandbox_image: default` as in [`examples/sandbox.yml`](../examples/sandbox.yml):

```yaml
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          model: ${{ vars.REDLINE_MODEL }}
          sandbox_image: default
```

## Install tools and dependencies with `setup`

`setup` is off by default. Pass a shell command to install project tools and dependencies inside the sandbox image before the review starts.

```yaml
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          model: ${{ vars.REDLINE_MODEL }}
          setup: |
            curl -fsSL https://bun.sh/install | bash
            bun install --frozen-lockfile --ignore-scripts
```

How `setup` runs:

- Redline runs `setup` after `collect` and before `review`. Skipped runs, such as drafts, forks, or no-op rebases, skip `setup`.
- Redline runs `setup` inside the chosen Docker image (`ghcr.io/polimath-labs/redline-sandbox` when `sandbox_image` is empty) with network access enabled.
- The container runs as the runner's `uid:gid` with `--read-only`, `--cap-drop=ALL`, and `--security-opt=no-new-privileges`. `/repo`, `/home/redline`, and a 1 GiB `/tmp` tmpfs are writable.
- Redline strips `GITHUB_TOKEN`, `GH_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, and all provider API keys before starting `setup`. Neither `input/` nor `state/` is mounted.
- Redline prepends `/home/redline/.local/bin`, `/home/redline/.bun/bin`, `/home/redline/.cargo/bin`, `/home/redline/go/bin`, and `/home/redline/bin` to `PATH`, and sets `CARGO_HOME=/home/redline/.cargo` and `GOPATH=/home/redline/go`.
- Because `setup` runs as a non-root user on a read-only root filesystem, it cannot run `apt-get`. Install user-space tools into `/home/redline` and dependencies into `/repo`.
- Pass flags that disable package lifecycle scripts, such as `--ignore-scripts`, so untrusted lockfiles cannot run postinstall hooks.
- `setup` requires Docker and fails the run if Docker is unavailable or the command exits non-zero.

## How the offline review sandbox runs

During `review`, Redline starts one container from the same image and runs each `shell` call with `docker exec`.

```text
Docker container             --network=none, --read-only, runner uid:gid
├── /repo                    repository checkout, read-only
├── /home/redline            tools and caches from setup, read-only
├── /review                  review inputs, read-only
└── /tmp                     512 MiB tmpfs, the only writable path
```

- `--network=none` blocks all inbound and outbound network traffic. Loopback (`localhost`) still works inside the container.
- `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, and `--user` set to the runner's `uid:gid` lock down the container.
- Docker limits the container to 2 GiB RAM, 2 CPUs, and 256 PIDs. Commands default to a 120s timeout (120s max), and output keeps head and tail up to 32 KiB.
- Redline sets `HOME=/home/redline`, `TMPDIR=/tmp`, `CARGO_HOME=/home/redline/.cargo`, `GOPATH=/home/redline/go`, `XDG_CACHE_HOME=/tmp/.cache`, `XDG_CONFIG_HOME=/tmp/.config`, and `PYTHONDONTWRITEBYTECODE=1`.
- Private state files in `$RUNNER_TEMP/redline/state/` never enter the container. No tokens or API keys enter its environment.

If Docker is unavailable or fails to start during `review`, Redline logs a notice and reviews with `read`, `glob`, and `grep` only.

### When `shell` is available

| Condition | Result |
| --- | --- |
| Both `sandbox_image` and `setup` are empty | No `shell` |
| `docker info` fails within 10s, such as on GitHub-hosted macOS runners | No `shell`, Redline logs a notice |
| `docker run`, including the image pull, takes over 120s or fails | No `shell`, Redline logs a notice |
| The container starts | `shell` is available |
| A review nears `timeout` | Redline reminds the agent to stop investigating and call `submit_review` |

### What the container sees

| Runner | Container | Access during `setup` | Access during `review` |
| --- | --- | --- | --- |
| `$GITHUB_WORKSPACE` | `/repo` (working directory) | Read-write | Read-only |
| `$RUNNER_TEMP/redline/home/` | `/home/redline` (`HOME`) | Read-write | Read-only |
| `$RUNNER_TEMP/redline/input/` | `/review` | Not mounted | Read-only |
| Nothing | `/tmp` (`TMPDIR`) | 1 GiB tmpfs | 512 MiB tmpfs |
| `$RUNNER_TEMP/redline/state/` | Not mounted | None | None |
| Runner tokens and API keys | Not passed | None | None |

On a self-hosted runner that runs as root, the container also runs as root. It still has no network, no capabilities, and a read-only filesystem during `review`.

## Recommended images by language

Copy a ready-made workflow from [`examples/`](../examples/), or pick an image that matches your stack:

| Stack | `sandbox_image` | `setup` | Example |
| --- | --- | --- | --- |
| CLI tools only | `default` (`redline-sandbox`) | none | [`examples/sandbox.yml`](../examples/sandbox.yml) |
| Bun and TypeScript | default (`redline-sandbox`) | Install `bun` and run `bun install --frozen-lockfile --ignore-scripts` | [`examples/bun.yml`](../examples/bun.yml) |
| Python with `uv` | default (`redline-sandbox`) | Install `uv` and run `uv sync --frozen --no-install-project` | [`examples/python.yml`](../examples/python.yml) |
| Node.js | `node:24-bookworm` | `npm ci --ignore-scripts` | [`examples/node.yml`](../examples/node.yml) |
| Rust | `rust:1-slim` | `cargo fetch --locked` | [`examples/rust.yml`](../examples/rust.yml) |
| Go | `golang:1-bookworm` | `go mod download` | [`examples/go.yml`](../examples/go.yml) |

- `node:24-bookworm` ships `git`, `python3`, `node`, and `npm`. Use `node:24-bookworm-slim` for a smaller pull if you don't need `git` or `python3`.
- `rust:1-slim` does not ship `git` or `python3`. For offline compilation checks, direct Cargo's build directory to `/tmp`, such as `CARGO_TARGET_DIR=/tmp/target cargo check --offline`.

## Builds, tests, and custom images

You can instruct the reviewer in `.github/redline/instructions.md` to run offline typechecks, linters, unit tests, or builds with `shell`. Direct build artifacts and test caches to `/tmp`, because `/repo` is read-only.

For heavy toolchains, extra OS packages, or browser tests like Playwright, build your own Docker image and publish it to GHCR or Docker Hub. Set `sandbox_image` to that image. For private registries, add a `docker login` step before Redline.

If your language stack needs an official Redline sandbox image, open an issue on [`polimath-labs/redline`](https://github.com/polimath-labs/redline/issues).
