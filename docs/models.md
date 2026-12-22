# Models and keys

Pick the model Redline reviews with, and pass that provider's API key.

## Choose a model

Redline has no default model. Set `model` in `provider/model` format and pass that provider's API key in `env`:

```yaml
      - uses: polimath-labs/redline@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          model: anthropic/claude-opus-5-5
```

Pick a model that supports tool calls. The reviewer reads repository files and submits its report through tools.

Redline calls your model provider directly from your CI runner with your API key. It never routes code through Redline servers. Gateways such as OpenRouter and Vercel AI Gateway pass your code on to the provider that runs the model.

Redline does not guess the provider from the API key format. The `provider/` prefix in `model` picks the SDK, and each SDK reads its own environment variable:

| Provider          | `model` prefix       | Environment variable                         | Notes |
| ----------------- | -------------------- | -------------------------------------------- | ----- |
| OpenCode Go       | `opencode-go/`       | `OPENCODE_API_KEY`                           | Calls `opencode.ai/inference/go` via `@opencode/ai-sdk-provider` with `x-opencode-session`. Bills your Go subscription. |
| OpenCode Console  | `opencode/`          | `OPENCODE_API_KEY`                           | Calls `opencode.ai/inference` via `@opencode/ai-sdk-provider` on each model's native API. Bills your workspace balance. |
| Anthropic         | `anthropic/`         | `ANTHROPIC_API_KEY`                          | Direct Anthropic Messages API. |
| OpenAI            | `openai/`            | `OPENAI_API_KEY`                             | Direct OpenAI API. |
| Google            | `google/`            | `GOOGLE_GENERATIVE_AI_API_KEY`               | Direct Gemini API. |
| OpenRouter        | `openrouter/`        | `OPENROUTER_API_KEY`                         | OpenAI-compatible endpoint at `openrouter.ai/api/v1`. |
| Vercel AI Gateway | `vercel/`            | `AI_GATEWAY_API_KEY`                         | Model IDs keep their own slash, as in `vercel/creator/model`. |
| xAI               | `xai/`               | `XAI_API_KEY`                                | Direct xAI API. |
| Groq              | `groq/`              | `GROQ_API_KEY`                               | Direct Groq API. |
| DeepSeek          | `deepseek/`          | `DEEPSEEK_API_KEY`                           | Direct DeepSeek API. |
| OpenAI-compatible | `openai-compatible/` | `OPENAI_BASE_URL`, optional `OPENAI_API_KEY` | Self-hosted servers or internal proxies. |

### Use Vercel AI Gateway

To review through [Vercel AI Gateway](https://vercel.com/docs/ai-gateway), set `model` to `vercel/` plus the model's Gateway ID, and pass `AI_GATEWAY_API_KEY`:

```yaml
      - uses: polimath-labs/redline@latest
        env:
          AI_GATEWAY_API_KEY: ${{ secrets.AI_GATEWAY_API_KEY }}
        with:
          model: vercel/deepseek/deepseek-v4.1-flash
```

### Use a custom OpenAI-compatible endpoint

To point Redline at vLLM, Ollama, LiteLLM, or an internal proxy, set `model` to `openai-compatible/<model>` and pass `OPENAI_BASE_URL`:

```yaml
      - uses: polimath-labs/redline@latest
        env:
          OPENAI_BASE_URL: https://llm.internal.example/v1
          OPENAI_API_KEY: ${{ secrets.INTERNAL_LLM_KEY }}
        with:
          model: openai-compatible/qwen3-coder
```

`OPENAI_API_KEY` is optional for `openai-compatible/` endpoints that do not require auth.

### Switch models with a repository variable

Copy [`templates/redline.yml`](../templates/redline.yml), which reads `model` from `${{ vars.REDLINE_MODEL }}`. Set `REDLINE_MODEL` under Settings > Secrets and variables > Actions > Variables, in the same `provider/model` format. When `REDLINE_MODEL` is empty, the review fails.

You can then switch between models from one provider without editing the workflow. To switch providers, add the new provider's key as a repository secret and pass it in `env`:

```yaml
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
          AI_GATEWAY_API_KEY: ${{ secrets.AI_GATEWAY_API_KEY }}
        with:
          model: ${{ vars.REDLINE_MODEL }}
```

You can pass several keys. Redline reads only the one your model's provider needs.
