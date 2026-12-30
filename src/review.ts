import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isStepCount, type LanguageModelUsage, type ModelMessage, streamText } from "ai";
import { homeDir, inputDir, log, main, stateDir } from "./github";
import prompt from "./prompts/review.md" with { type: "text" };
import { resolveModel } from "./providers";
import { resolveSandboxImage, startSandbox, stopSandbox } from "./sandbox";
import { contextSchema, errorMessage, parseTimeout, readJson } from "./schema";
import { glob, grep, read, shell, submitReview } from "./tools";

const recoverySteps = 5;
const recoveryGraceMs = 2 * 60_000;
const streamRetries = 2;
const stepTimeouts = { firstChunkMs: 180_000, chunkMs: 120_000, stepMs: 360_000 };

type UsageTotals = {
  steps: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
};

function addUsage(totals: UsageTotals, usage: LanguageModelUsage): void {
  totals.steps++;
  totals.input += usage.inputTokens ?? 0;
  totals.cacheRead += usage.inputTokenDetails.cacheReadTokens ?? 0;
  totals.cacheWrite += usage.inputTokenDetails.cacheWriteTokens ?? 0;
  totals.output += usage.outputTokens ?? 0;
  totals.reasoning += usage.outputTokenDetails.reasoningTokens ?? 0;
}

function formatUsage(totals: UsageTotals): string {
  const cacheDetails: string[] = [];
  if (totals.cacheRead > 0) cacheDetails.push(`${totals.cacheRead} cached`);
  if (totals.cacheWrite > 0) cacheDetails.push(`${totals.cacheWrite} cache-write`);
  const input = cacheDetails.length > 0 ? `${totals.input} in (${cacheDetails.join(", ")})` : `${totals.input} in`;
  const output = totals.reasoning > 0 ? `${totals.output} out (${totals.reasoning} reasoning)` : `${totals.output} out`;
  return `${input} / ${output} tokens`;
}

function readAttachment(filename: string, heading: string): string {
  const path = join(inputDir, filename);
  if (!existsSync(path)) return "";
  return `## ${heading} (${filename})\n\n${readFileSync(path, "utf8").trim()}`;
}

function buildUserPrompt(pr: number, timeoutMinutes: number): string {
  return [
    `Review PR #${pr}. Start with /review/pr.json and /review/diff.patch. Submit the result with submit_review.`,
    `You have up to ${timeoutMinutes} minutes. Plan your work around that limit.`,
    readAttachment("instructions.md", "Team review rules from base branch"),
    readAttachment("request.md", "Maintainer review request"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildProviderOptions(sessionId: string) {
  const shortCacheKey = `redline-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
  return {
    anthropic: { cacheControl: { type: "ephemeral" as const } },
    gateway: { sessionId: shortCacheKey, caching: "auto" as const },
    openai: { promptCacheKey: shortCacheKey },
    xai: { promptCacheKey: shortCacheKey },
  };
}

function createTimeoutReminders(startMs: number, timeoutMinutes: number) {
  const wrapUpMinutes = Math.max(timeoutMinutes - 5, timeoutMinutes * (2 / 3));
  const submitMinutes = Math.max(timeoutMinutes - 2, timeoutMinutes * 0.85);
  let wrapUpSent = false;
  let submitSent = false;

  return ({ messages }: { messages: ModelMessage[] }) => {
    const minutes = (Date.now() - startMs) / 60_000;
    const clock = `${minutes.toFixed(1)} min elapsed (limit ${timeoutMinutes} min)`;
    if (minutes >= submitMinutes && !submitSent) {
      submitSent = true;
      wrapUpSent = true;
      return {
        messages: [
          ...messages,
          {
            role: "user" as const,
            content: `${clock}. Stop investigating and call submit_review now with the evidence you already gathered. If coverage is incomplete, set status to incomplete and list unread code in gaps.`,
          },
        ],
      };
    }
    if (minutes >= wrapUpMinutes && !wrapUpSent) {
      wrapUpSent = true;
      return {
        messages: [
          ...messages,
          {
            role: "user" as const,
            content: `${clock}. Stop starting new investigations and finish checking your remaining candidates so you can call submit_review soon.`,
          },
        ],
      };
    }
    return undefined;
  };
}

export async function review(): Promise<void> {
  await main(async () => {
    const context = readJson(join(stateDir, "context.json"), contextSchema);
    const reviewPath = join(stateDir, "review.json");
    rmSync(reviewPath, { force: true });
    const modelSpec = process.env.MODEL;
    if (!modelSpec) throw new Error("No model set. Set the model input in provider/model format.");

    const sessionId = `redline-${context.repository}-${context.pr}-${context.head.slice(0, 7)}-${Date.now()}`;
    const providerOptions = buildProviderOptions(sessionId);
    const model = resolveModel(modelSpec, sessionId);
    const timeoutMinutes = context.timeout ?? parseTimeout(process.env.TIMEOUT);
    const timeoutMs = timeoutMinutes * 60_000;
    const startMs = Date.now();
    const sandboxImage = resolveSandboxImage(process.env.SANDBOX_IMAGE, Boolean(process.env.REDLINE_SETUP?.trim()));
    const container = startSandbox(sandboxImage, process.cwd(), inputDir, homeDir, timeoutMinutes);

    const tools = {
      read,
      glob,
      grep,
      submit_review: submitReview(context, reviewPath),
      ...(container ? { shell: shell(container) } : {}),
    };

    const isSubmitted = () => existsSync(reviewPath);
    const totals: UsageTotals = { steps: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };

    async function runPass(options: {
      messages: ModelMessage[];
      abortSignal: AbortSignal;
      maxSteps?: number;
      prepareStep?: Parameters<typeof streamText<typeof tools>>[0]["prepareStep"];
    }) {
      let committed = options.messages;
      let stepInput = options.messages;
      let fatalError: unknown;
      let aborted = false;
      let abortReason: unknown;

      const result = streamText({
        model,
        instructions: prompt,
        messages: options.messages,
        tools,
        providerOptions,
        stopWhen: options.maxSteps ? [isSubmitted, isStepCount(options.maxSteps)] : isSubmitted,
        abortSignal: options.abortSignal,
        timeout: stepTimeouts,
        streamRetries,
        prepareStep: async (step) => {
          const override = await options.prepareStep?.(step);
          stepInput = override?.messages ?? step.messages;
          return override;
        },
        onError: ({ error }) => {
          fatalError = error;
        },
        onStepError: ({ error }) => {
          fatalError = error;
        },
        onAbort: ({ reason }) => {
          aborted = true;
          abortReason = reason;
        },
        onStepEnd: (step) => {
          addUsage(totals, step.usage);
          if (step.finishReason === "error") return;
          fatalError = undefined;
          committed = [...stepInput, ...step.response.messages];
        },
      });

      await result.consumeStream({
        onError: (error) => {
          fatalError ??= error;
        },
      });

      if (!isSubmitted() && !aborted && fatalError !== undefined) throw fatalError;
      return { aborted, abortReason, messages: committed };
    }

    try {
      const first = await runPass({
        messages: [{ role: "user", content: buildUserPrompt(context.pr, timeoutMinutes) }],
        abortSignal: AbortSignal.timeout(timeoutMs),
        prepareStep: createTimeoutReminders(startMs, timeoutMinutes),
      });

      if (first.aborted && !isSubmitted() && totals.steps === 0) {
        throw first.abortReason ?? new Error(`Review timed out after ${timeoutMinutes}m.`);
      }

      if (!isSubmitted()) {
        const remainingMs = Math.max(0, startMs + timeoutMs - Date.now());
        const graceMs = first.aborted ? recoveryGraceMs : Math.max(remainingMs, recoveryGraceMs);
        const reason = first.abortReason !== undefined ? errorMessage(first.abortReason) : `timeout after ${timeoutMinutes}m`;
        log(
          first.aborted
            ? `Review stopped early (${reason}). Allowing 2m for a final submission.`
            : "Agent stopped without calling submit_review. Sending one final submission reminder.",
        );
        const reminder = first.aborted
          ? "Time limit reached. Stop investigating and call submit_review now with what you already proved. Set status to incomplete and list unread code in gaps."
          : "You ended without calling submit_review. Call submit_review now with your finished review. If coverage is incomplete, set status to incomplete and list unread code in gaps.";
        const recovery = await runPass({
          messages: [...first.messages, { role: "user", content: reminder }],
          abortSignal: AbortSignal.timeout(graceMs),
          maxSteps: recoverySteps,
        });
        if (!isSubmitted() && recovery.aborted) {
          throw recovery.abortReason ?? new Error("Recovery timed out before submitting a review.");
        }
      }

      const seconds = Math.round((Date.now() - startMs) / 1000);
      log(`Review session finished in ${seconds}s (${totals.steps} steps, ${formatUsage(totals)}, model ${modelSpec}).`);

      if (!isSubmitted()) throw new Error("The agent ended without submitting a review.");
    } finally {
      if (container) stopSandbox(container);
    }
  });
}
