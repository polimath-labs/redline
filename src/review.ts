import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateText, type ModelMessage, stepCountIs } from "ai";
import { homeDir, inputDir, log, main, stateDir } from "./github";
import prompt from "./prompts/review.md" with { type: "text" };
import { resolveModel } from "./providers";
import { resolveSandboxImage, startSandbox, stopSandbox } from "./sandbox";
import { contextSchema, readJson } from "./schema";
import { glob, grep, read, shell, submitReview } from "./tools";

const wrapUpMinutes = 10;
const submitMinutes = 13;
const hardLimitMinutes = 15;
const maxSteps = 120;
const wrapUpStep = 100;
const submitStep = 112;
const recoverySteps = 5;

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

// Keeps the tool list fixed across steps (avoiding prompt-cache busts and prefix-check errors)
// while blocking further investigation once the submit-only window begins.
function gateTool<T extends { execute?: (...args: never[]) => unknown }>(base: T, isSubmitOnly: () => boolean): T {
  const run = base.execute;
  if (!run) return base;
  const execute = (...args: Parameters<typeof run>) => {
    if (isSubmitOnly()) return "Time or step limit reached. Stop investigating and call submit_review now.";
    return run(...args);
  };
  return { ...base, execute } as T;
}

export async function review(): Promise<void> {
  await main(async () => {
    const context = readJson(join(stateDir, "context.json"), contextSchema);
    const reviewPath = join(stateDir, "review.json");
    rmSync(reviewPath, { force: true });
    const modelSpec = process.env.MODEL;
    if (!modelSpec) throw new Error("No model set. Set the model input in provider/model format.");
    const model = resolveModel(modelSpec, `redline-${context.repository}-${context.pr}-${context.head.slice(0, 7)}-${Date.now()}`);
    const start = Date.now();
    const sandboxImage = resolveSandboxImage(process.env.SANDBOX_IMAGE, Boolean(process.env.REDLINE_SETUP?.trim()));
    const container = startSandbox(sandboxImage, process.cwd(), inputDir, homeDir);

    const userPrompt = [
      `Review PR #${context.pr}. Start with /review/pr.json and /review/diff.patch. Submit the result with submit_review.`,
      readAttachment("project.md", "Project context from base branch"),
      readAttachment("instructions.md", "Team review rules from base branch"),
      readAttachment("request.md", "Maintainer review request"),
    ]
      .filter(Boolean)
      .join("\n\n");

    let wrapUpSent = false;
    let submitSent = false;
    let submitOnly = false;
    const isSubmitOnly = () => submitOnly;

    // The model only sees shell when the sandbox started.
    const tools = {
      read: gateTool(read, isSubmitOnly),
      glob: gateTool(glob, isSubmitOnly),
      grep: gateTool(grep, isSubmitOnly),
      submit_review: submitReview(context, reviewPath),
      ...(container ? { shell: gateTool(shell(container), isSubmitOnly) } : {}),
    };

    const initialMessages: ModelMessage[] = [{ role: "user", content: userPrompt }];
    let lastStepMessages: ModelMessage[] = initialMessages;
    const abortSignal = AbortSignal.timeout(hardLimitMinutes * 60_000);

    try {
      const first = await generateText({
        model,
        instructions: prompt,
        messages: initialMessages,
        tools,
        providerOptions,
        stopWhen: [() => existsSync(reviewPath), stepCountIs(maxSteps)],
        abortSignal,
        prepareStep: ({ messages, stepNumber }) => {
          const minutes = (Date.now() - start) / 60_000;
          const clock = `${minutes.toFixed(1)} min elapsed (limit ${hardLimitMinutes} min), step ${stepNumber}/${maxSteps}`;
          if ((minutes >= submitMinutes || stepNumber >= submitStep) && !submitSent) {
            submitSent = true;
            wrapUpSent = true;
            submitOnly = true;
            lastStepMessages = [
              ...messages,
              {
                role: "user",
                content: `${clock}. Stop investigating and call submit_review now with the evidence you already gathered. If coverage is incomplete, set status to incomplete and list unread code in gaps.`,
              },
            ];
            return { messages: lastStepMessages };
          }
          if ((minutes >= wrapUpMinutes || stepNumber >= wrapUpStep) && !wrapUpSent) {
            wrapUpSent = true;
            lastStepMessages = [
              ...messages,
              {
                role: "user",
                content: `${clock}. Stop starting new investigations and finish checking your remaining candidates so you can call submit_review soon.`,
              },
            ];
            return { messages: lastStepMessages };
          }
          lastStepMessages = messages;
          return undefined;
        },
      });

      let steps = first.steps.length;
      let inputTokens = first.totalUsage.inputTokens ?? 0;
      let outputTokens = first.totalUsage.outputTokens ?? 0;

      if (!existsSync(reviewPath) && !abortSignal.aborted) {
        submitOnly = true;
        log("Agent stopped without calling submit_review. Sending one final submission reminder.");
        const recovery = await generateText({
          model,
          instructions: prompt,
          messages: [
            ...lastStepMessages,
            ...(first.steps.at(-1)?.response.messages ?? []),
            {
              role: "user",
              content:
                "You ended without calling submit_review. Call submit_review now with your finished review. If coverage is incomplete, set status to incomplete and list unread code in gaps.",
            },
          ],
          tools,
          providerOptions,
          stopWhen: [() => existsSync(reviewPath), stepCountIs(recoverySteps)],
          abortSignal,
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
