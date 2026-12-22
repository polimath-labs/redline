import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateText, stepCountIs } from "ai";
import { homeDir, inputDir, log, main, stateDir } from "./github";
import prompt from "./prompts/review.md" with { type: "text" };
import { resolveModel } from "./providers";
import { resolveSandboxImage, startSandbox, stopSandbox } from "./sandbox";
import { contextSchema, readJson } from "./schema";
import { glob, grep, read, shell, submitReview } from "./tools";

const messages = {
  wrapUp:
    "Stop starting new investigations and resolve candidates already under review. Update your working summary with confirmed findings, rejected candidates and their reasons, and unfinished checks.",
  submitNow:
    "You are almost out of time. Stop investigating and consolidate your review using the evidence you already gathered. Review your findings, drop unsupported claims, merge duplicates, and rank the remaining findings by impact. Call submit_review before the time limit. If coverage is incomplete, set status to incomplete and list unfinished checks in gaps.",
};

const wrapUpMinutes = 10;
const submitMinutes = 13;
const hardLimitMinutes = 15;
const maxSteps = 120;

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

    try {
      const result = await generateText({
        model,
        instructions: prompt,
        prompt: userPrompt,
        // The model only sees shell when the sandbox started.
        tools: { read, glob, grep, submit_review: submitReview(context, reviewPath), ...(container ? { shell: shell(container) } : {}) },
        stopWhen: [() => existsSync(reviewPath), stepCountIs(maxSteps)],
        abortSignal: AbortSignal.timeout(hardLimitMinutes * 60_000),
        prepareStep: () => {
          const minutes = (Date.now() - start) / 60_000;
          if (minutes >= submitMinutes) return { instructions: `${prompt}\n\n${messages.submitNow}`, activeTools: ["submit_review"] };
          if (minutes >= wrapUpMinutes) return { instructions: `${prompt}\n\n${messages.wrapUp}` };
          return undefined;
        },
      });

      const seconds = Math.round((Date.now() - start) / 1000);
      const inputTokens = result.totalUsage.inputTokens ?? 0;
      const outputTokens = result.totalUsage.outputTokens ?? 0;
      log(`Review session finished in ${seconds}s (${result.steps.length} steps, ${inputTokens} in / ${outputTokens} out tokens, model ${modelSpec}).`);

      if (!existsSync(reviewPath)) throw new Error("The agent ended without submitting a review.");
    } finally {
      if (container) stopSandbox(container);
    }
  });
}
