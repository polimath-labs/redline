import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateText, type ModelMessage, stepCountIs } from "ai";
import { homeDir, inputDir, log, main, stateDir } from "./github";
import prompt from "./prompts/review.md" with { type: "text" };
import { resolveModel } from "./providers";
import { resolveSandboxImage, startSandbox, stopSandbox } from "./sandbox";
import { contextSchema, parseTimeout, readJson } from "./schema";
import { glob, grep, read, shell, submitReview } from "./tools";

const recoverySteps = 5;
const recoveryGraceMs = 2 * 60_000;

const providerOptions = {
  anthropic: {
    cacheControl: { type: "ephemeral" as const },
  },
};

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
    const model = resolveModel(modelSpec, `redline-${context.repository}-${context.pr}-${context.head.slice(0, 7)}-${Date.now()}`);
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
    let steps = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let wrapUpSent = false;
    let submitSent = false;
    const deadlineMs = timeoutMinutes * 60_000;
    const firstSignal = AbortSignal.timeout(deadlineMs);

    try {
      try {
        await generateText({
          model,
          instructions: prompt,
          messages: initialMessages,
          tools,
          providerOptions,
          stopWhen: () => existsSync(reviewPath),
          abortSignal: firstSignal,
          prepareStep: ({ messages }) => {
            const minutes = (Date.now() - start) / 60_000;
            const clock = `${minutes.toFixed(1)} min elapsed (limit ${timeoutMinutes} min)`;
            if (minutes >= submitMinutes && !submitSent) {
              submitSent = true;
              wrapUpSent = true;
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
              wrapUpSent = true;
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
          onStepEnd: (step) => {
            steps++;
            inputTokens += step.usage.inputTokens ?? 0;
            outputTokens += step.usage.outputTokens ?? 0;
            recoveryMessages = [...stepInputMessages, ...step.response.messages];
          },
        });
      } catch (error) {
        if (!firstSignal.aborted) throw error;
        if (!existsSync(reviewPath) && steps === 0) throw error;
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
        const recovery = await generateText({
          model,
          instructions: prompt,
          messages: [...recoveryMessages, { role: "user", content: reminder }],
          tools,
          providerOptions,
          stopWhen: [() => existsSync(reviewPath), stepCountIs(recoverySteps)],
          abortSignal: recoverySignal,
        });
        steps += recovery.steps.length;
        inputTokens += recovery.totalUsage.inputTokens ?? 0;
        outputTokens += recovery.totalUsage.outputTokens ?? 0;
      }

      const seconds = Math.round((Date.now() - start) / 1000);
      log(`Review session finished in ${seconds}s (${steps} steps, ${inputTokens} in / ${outputTokens} out tokens, model ${modelSpec}).`);

      if (!existsSync(reviewPath)) throw new Error("The agent ended without submitting a review.");
    } finally {
      if (container) stopSandbox(container);
    }
  });
}
