# Architecture, providers, and security

## Pipeline

Redline runs four subcommands from one Node.js bundle (`redline.mjs`):

1. **`resolve`**: Checks the GitHub event, skips drafts, forks, closed PRs, and unauthorized comments, reacts to `/redline review` commands, and writes `state/trigger.json`.
2. **`collect`**: Computes the diff (full or incremental since the last posted review), checks whether a rebase left the patch unchanged, gathers unresolved bot threads and stacked PR context, reads `.github/redline/instructions.md` and `AGENTS.md`/`CLAUDE.md` from the base branch, and writes `input/*` and `state/context.json`.
Between `collect` and `review`, the action runs the optional `setup` command. See [setup-and-sandbox.md](setup-and-sandbox.md).

3. **`review`**: Runs the Vercel AI SDK review loop with `read`, `glob`, `grep`, optional sandboxed `bash`, and `submit_review`. Enforces a 10-minute wrap-up nudge, a 13-minute submit-only phase (`activeTools: ["submit_review"]`), and a 15-minute hard abort.
4. **`publish`**: Validates `state/review.json`, posts the PR review and inline comments, resolves threads whose findings are fixed, and fails the check when merge risk meets or exceeds `fail_on`.

## Artifact layout (`REDLINE_DIR`)

All generated files live outside the repository checkout under `$RUNNER_TEMP/redline` (`REDLINE_DIR`):

- **`REDLINE_DIR/state/`** (harness-private, never accessible to the agent): `trigger.json`, `context.json`, `review.json`.
- **`REDLINE_DIR/input/`** (read-only agent inputs, exposed at `/review/`): `pr.json`, `diff.patch`, `functions.patch`, `related.md`, `pr.patch`, `project.md`, `instructions.md`, `request.md`.

Keeping artifacts outside `$GITHUB_WORKSPACE` keeps `git status` clean and prevents agent tools from reading or overwriting harness state.

## Providers and models

Redline calls your model provider directly from your CI runner using your API key. It never routes code through Redline servers.

Redline does not guess the provider from the API key format. The `provider/` prefix in `model` selects the provider SDK, which then reads that provider's environment variable:

| Provider          | `model` prefix       | Environment variable                            | Notes |
| ----------------- | -------------------- | ----------------------------------------------- | ----- |
| OpenCode Go       | `opencode-go/`       | `OPENCODE_API_KEY`                              | Uses `@opencode/ai-sdk-provider` (`opencode.go()`) against `opencode.ai/inference/go` with `x-opencode-session`. Bills to your Go subscription. |
| OpenCode Console  | `opencode/`          | `OPENCODE_API_KEY`                              | Uses `@opencode/ai-sdk-provider` (`opencode()`) against `opencode.ai/inference` on each model's native API (Messages, Responses, Gemini, or Chat Completions). Bills to workspace balance. |
| Anthropic         | `anthropic/`         | `ANTHROPIC_API_KEY`                             | Direct Anthropic Messages API. |
| OpenAI            | `openai/`            | `OPENAI_API_KEY`                                | Direct OpenAI API. |
| Google            | `google/`            | `GOOGLE_GENERATIVE_AI_API_KEY`                  | Direct Gemini API. |
| OpenRouter        | `openrouter/`        | `OPENROUTER_API_KEY`                            | OpenAI-compatible at `openrouter.ai/api/v1`. |
| xAI               | `xai/`               | `XAI_API_KEY`                                   | Direct xAI API. |
| Groq              | `groq/`              | `GROQ_API_KEY`                                  | Direct Groq API. |
| DeepSeek          | `deepseek/`          | `DEEPSEEK_API_KEY`                              | Direct DeepSeek API. |
| OpenAI-compatible | `openai-compatible/` | `OPENAI_BASE_URL` (+ optional `OPENAI_API_KEY`) | Self-hosted or proxy endpoints. |

### Custom OpenAI-compatible endpoints

To use a self-hosted model server or internal proxy (such as vLLM, Ollama, or LiteLLM), set `model: openai-compatible/<model>` and pass `OPENAI_BASE_URL`:

```yaml
      - uses: polimath-labs/redline@v1
        env:
          OPENAI_BASE_URL: https://llm.internal.example/v1
          OPENAI_API_KEY: ${{ secrets.INTERNAL_LLM_KEY }}
        with:
          model: openai-compatible/qwen3-coder
```

### Change models with a repository variable

Use [`templates/redline.yml`](../templates/redline.yml) to read the model from `REDLINE_MODEL` under Settings, Secrets and variables, Actions, Variables. When it's empty, Redline falls back to `opencode-go/glm-5.3-flash`.

## Stacked PRs and rebase skipping

- Every posted review includes `<!-- redline:base <ref> -->` and `<!-- redline:patch <patch-id> -->` (from `git patch-id --stable`).
- If an automatic run triggers after a rebase or base-branch merge whose normalized patch matches the last review, `collect` skips the redundant LLM run. Manual `/redline review` requests still run.
- When open PRs chain via `head.ref` and `base.ref`, `collect` writes the ordered chain into `pr.json` under `stack`.

## Release distribution

- `dist/` is gitignored and never committed.
- Pushing a bumped `package.json` version (`X.Y.Z`, strictly above the latest `v*.*.*` tag) to `main` triggers `.github/workflows/release.yml`. It typechecks, builds `dist/redline.mjs` and `dist/checksums.txt`, creates release `vX.Y.Z`, and moves the `v<major>` and `latest` tags.
- `action.yml` downloads and sha256-verifies `redline.mjs` (cached by version) and runs it on the runner's preinstalled Node.js. If a local `dist/redline.mjs` exists in the action checkout, `action.yml` uses it directly.
