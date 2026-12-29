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
const maxStallRetries = 2;
const streamRetries = 2;
const stepTimeouts = {
  firstChunkMs: 180_000,
  chunkMs: 120_000,
  stepMs: 360_000,
};

type TokenTotals = {
  steps: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
};

function addUsage(totals: TokenTotals, usage: LanguageModelUsage): void {
  totals.input += usage.inputTokens ?? 0;
  totals.cacheRead += usage.inputTokenDetails.cacheReadTokens ?? 0;
  totals.cacheWrite += usage.inputTokenDetails.cacheWriteTokens ?? 0;
  totals.output += usage.outputTokens ?? 0;
  totals.reasoning += usage.outputTokenDetails.reasoningTokens ?? 0;
}

function formatTokens(totals: TokenTotals): string {
  const inputParts = [
    totals.cacheRead > 0 ? `${totals.cacheRead} cached` : "",
    totals.cacheWrite > 0 ? `${totals.cacheWrite} cache-write` : "",
  ].filter(Boolean);
  const outputParts = [totals.reasoning > 0 ? `${totals.reasoning} reasoning` : ""].filter(Boolean);
  const inDetail = inputParts.length > 0 ? ` (${inputParts.join(", ")})` : "";
  const outDetail = outputParts.length > 0 ? ` (${outputParts.join(", ")})` : "";
  return `${totals.input} in${inDetail} / ${totals.output} out${outDetail} tokens`;
}

function readAttachment(filename: string, heading: string): string {
  const path = join(inputDir, filename);
  if (!existsSync(path)) return "";
  return `## ${heading} (${filename})\n\n${readFileSync(path, "utf8").trim()}`;
}

export async function review(): Promise<void> {
  await main(async () => {
    const context = readJson(join(stateDir, "context.json"), contextSchema);
    const reviewPath = join(stateDir, "review.json");
    rmSync(reviewPath, { force: true });
    const modelSpec = process.env.MODEL;
    if (!modelSpec) throw new Error("No model set. Set the model input in provider/model format.");
    const sessionId = `redline-${context.repository}-${context.pr}-${context.head.slice(0, 7)}-${Date.now()}`;
    // Short hash stays under provider promptCacheKey length limits even for long repository names.
    const cacheKey = `redline-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
    const providerOptions = {
      anthropic: {
        cacheControl: { type: "ephemeral" as const },
      },
      gateway: {
        sessionId: cacheKey,
        caching: "auto" as const,
      },
      openai: {
        promptCacheKey: cacheKey,
      },
      xai: {
        promptCacheKey: cacheKey,
      },
    };
    const model = resolveModel(modelSpec, sessionId);
    const configuredTimeout = parseTimeout(process.env.TIMEOUT);
    const timeoutMinutes = context.timeout ?? configuredTimeout;
    const wrapUpMinutes = Math.max(timeoutMinutes - 5, timeoutMinutes * (2 / 3));
    const submitMinutes = Math.max(timeoutMinutes - 2, timeoutMinutes * 0.85);
    const start = Date.now();
    const sandboxImage = resolveSandboxImage(process.env.SANDBOX_IMAGE, Boolean(process.env.REDLINE_SETUP?.trim()));
    const container = startSandbox(sandboxImage, process.cwd(), inputDir, homeDir, timeoutMinutes);

    const userPrompt = [
      `Review PR #${context.pr}. Start with /review/pr.json and /review/diff.patch. Submit the result with submit_review.`,
      `You have up to ${timeoutMinutes} minutes. Plan your work around that limit.`,
      readAttachment("instructions.md", "Team review rules from base branch"),
      readAttachment("request.md", "Maintainer review request"),
    ]
      .filter(Boolean)
      .join("\n\n");

    // The model only sees shell when the sandbox started.
    const tools = {
      read,
      glob,
      grep,
      submit_review: submitReview(context, reviewPath),
      ...(container ? { shell: shell(container) } : {}),
    };

    const initialMessages: ModelMessage[] = [{ role: "user", content: userPrompt }];
    let stepInputMessages: ModelMessage[] = initialMessages;
    let recoveryMessages: ModelMessage[] = initialMessages;
    const totals: TokenTotals = { steps: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
    let wrapUpSent = false;
    let submitSent = false;
    let pendingReminder: "wrapUp" | "submit" | undefined;
    const deadlineMs = timeoutMinutes * 60_000;
    const firstSignal = AbortSignal.timeout(deadlineMs);

    const runLoop = async (options: {
      messages: ModelMessage[];
      stopWhen: Parameters<typeof streamText<typeof tools>>[0]["stopWhen"];
      abortSignal: AbortSignal;
      prepareStep: NonNullable<Parameters<typeof streamText<typeof tools>>[0]["prepareStep"]>;
    }) => {
      let streamError: unknown;
      let consumeError: unknown;
      let aborted = false;
      let abortReason: unknown;
      const result = streamText({
        model,
        instructions: prompt,
        messages: options.messages,
        tools,
        providerOptions,
        stopWhen: options.stopWhen,
        abortSignal: options.abortSignal,
        timeout: stepTimeouts,
        streamRetries,
        prepareStep: options.prepareStep,
        onError: ({ error }) => {
          streamError = error;
        },
        onStepError: ({ error }) => {
          streamError = error;
        },
        onAbort: ({ reason }) => {
          aborted = true;
          abortReason = reason;
        },
        onStepEnd: (step) => {
          totals.steps++;
          addUsage(totals, step.usage);
          if (step.finishReason === "error") return;
          streamError = undefined;
          recoveryMessages = [...stepInputMessages, ...step.response.messages];
          if (pendingReminder === "submit") {
            submitSent = true;
            wrapUpSent = true;
          } else if (pendingReminder === "wrapUp") {
            wrapUpSent = true;
          }
          pendingReminder = undefined;
        },
      });
      await result.consumeStream({
        onError: (error) => {
          consumeError ??= error;
        },
      });
      if (aborted) return { aborted: true as const, abortReason };
      if (streamError !== undefined) throw streamError;
      if (consumeError !== undefined) throw consumeError;
      await result.steps;
      return { aborted: false as const };
    };

    try {
      let stallRetries = 0;
      while (!existsSync(reviewPath)) {
        const outcome = await runLoop({
          messages: recoveryMessages,
          stopWhen: () => existsSync(reviewPath),
          abortSignal: firstSignal,
          prepareStep: ({ messages }) => {
            pendingReminder = undefined;
            const minutes = (Date.now() - start) / 60_000;
            const clock = `${minutes.toFixed(1)} min elapsed (limit ${timeoutMinutes} min)`;
            if (minutes >= submitMinutes && !submitSent) {
              pendingReminder = "submit";
              stepInputMessages = [
                ...messages,
                {
                  role: "user",
                  content: `${clock}. Stop investigating and call submit_review now with the evidence you already gathered. If coverage is incomplete, set status to incomplete and list unread code in gaps.`,
                },
              ];
              return { messages: stepInputMessages };
            }
            if (minutes >= wrapUpMinutes && !wrapUpSent) {
              pendingReminder = "wrapUp";
              stepInputMessages = [
                ...messages,
                {
                  role: "user",
                  content: `${clock}. Stop starting new investigations and finish checking your remaining candidates so you can call submit_review soon.`,
                },
              ];
              return { messages: stepInputMessages };
            }
            stepInputMessages = messages;
            return undefined;
          },
        });
        if (!outcome.aborted || existsSync(reviewPath)) break;
        // Step and chunk timeouts abort streamText via onAbort while firstSignal stays un-aborted.
        if (firstSignal.aborted) {
          if (totals.steps === 0) throw outcome.abortReason ?? new Error(`Review timed out after ${timeoutMinutes}m.`);
          break;
        }
        if (stallRetries >= maxStallRetries) {
          throw outcome.abortReason ?? new Error("Review stalled before completing a step.");
        }
        stallRetries++;
        log(`Step stalled (${errorMessage(outcome.abortReason)}). Retrying from step ${totals.steps} (${stallRetries}/${maxStallRetries}).`);
      }

      if (!existsSync(reviewPath)) {
        const timedOut = firstSignal.aborted;
        const remainingMs = Math.max(0, start + deadlineMs - Date.now());
        // Give recovery its own short grace window so a timeout can still submit an incomplete review.
        const recoverySignal = AbortSignal.timeout(timedOut ? recoveryGraceMs : Math.max(remainingMs, recoveryGraceMs));
        log(
          timedOut
            ? `Review hit the ${timeoutMinutes}m timeout without calling submit_review. Allowing 2m for a final submission.`
            : "Agent stopped without calling submit_review. Sending one final submission reminder.",
        );
        const reminder = timedOut
          ? "Time limit reached. Stop investigating and call submit_review now with the evidence you already gathered. Set status to incomplete and list unread code in gaps."
          : "You ended without calling submit_review. Call submit_review now with your finished review. If coverage is incomplete, set status to incomplete and list unread code in gaps.";
        const outcome = await runLoop({
          messages: [...recoveryMessages, { role: "user", content: reminder }],
          stopWhen: [() => existsSync(reviewPath), isStepCount(recoverySteps)],
          abortSignal: recoverySignal,
          prepareStep: ({ messages }) => {
            pendingReminder = undefined;
            stepInputMessages = messages;
            return undefined;
          },
        });
        if (!existsSync(reviewPath) && outcome.aborted) {
          throw outcome.abortReason ?? new Error("Recovery timed out before submitting a review.");
        }
      }

      const seconds = Math.round((Date.now() - start) / 1000);
      log(`Review session finished in ${seconds}s (${totals.steps} steps, ${formatTokens(totals)}, model ${modelSpec}).`);

      if (!existsSync(reviewPath)) throw new Error("The agent ended without submitting a review.");
    } finally {
      if (container) stopSandbox(container);
    }
  });
}
