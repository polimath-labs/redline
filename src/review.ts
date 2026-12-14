import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateText, stepCountIs } from "ai";
import { inputDir, log, main, stateDir } from "./github";
import prompt from "./prompts/review.md" with { type: "text" };
import { resolveModel } from "./providers";
import { startSandbox } from "./sandbox";
import { contextSchema, readJson } from "./schema";
import { createTools } from "./tools";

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

function readAttachment(dir: string, filename: string, heading: string) {
  const path = join(dir, filename);
  if (!existsSync(path)) return "";
  return `## ${heading} (${filename})\n\n${readFileSync(path, "utf8").trim()}`;
}

export async function review() {
  await main(async () => {
    const repoRoot = process.cwd();
    const context = readJson(join(stateDir, "context.json"), contextSchema);
    const reviewOutputPath = join(stateDir, "review.json");
    const modelSpec = process.env.MODEL || "opencode-go/glm-5.3-flash";
    const model = resolveModel(modelSpec);
    const start = Date.now();
    const reached = (minutes: number) => Date.now() - start >= minutes * 60_000;

    const sandbox = startSandbox({
      image: process.env.SANDBOX_IMAGE ?? "node:24-bookworm",
      repoRoot,
      inputDir,
    });

    try {
      let submitted = false;
      const tools = createTools({
        repoRoot,
        inputDir,
        reviewOutputPath,
        context,
        sandbox,
        onSubmitted: () => {
          submitted = true;
        },
      });

      const attachments = [
        readAttachment(inputDir, "project.md", "Project context from base branch"),
        readAttachment(inputDir, "instructions.md", "Team review rules from base branch"),
        readAttachment(inputDir, "request.md", "Maintainer review request"),
      ].filter(Boolean);

      const userPrompt = [
        `Review PR #${context.pr}. Start with /review/pr.json and /review/diff.patch. Submit the result with submit_review.`,
        ...attachments,
      ].join("\n\n");

      const result = await generateText({
        model,
        instructions: prompt,
        prompt: userPrompt,
        tools,
        stopWhen: [() => submitted, stepCountIs(maxSteps)],
        abortSignal: AbortSignal.timeout(hardLimitMinutes * 60_000),
        prepareStep: ({ initialInstructions }) => {
          const base = typeof initialInstructions === "string" ? initialInstructions : prompt;
          if (reached(submitMinutes)) {
            return {
              instructions: `${base}\n\n${messages.submitNow}`,
              activeTools: ["submit_review"],
            };
          }
          if (reached(wrapUpMinutes)) {
            return {
              instructions: `${base}\n\n${messages.wrapUp}`,
            };
          }
          return undefined;
        },
      });

      const seconds = Math.round((Date.now() - start) / 1000);
      const inputTokens = result.totalUsage.inputTokens ?? 0;
      const outputTokens = result.totalUsage.outputTokens ?? 0;
      log(`Review session finished in ${seconds}s (${result.steps.length} steps, ${inputTokens} in / ${outputTokens} out tokens, model ${modelSpec}).`);

      if (!existsSync(reviewOutputPath)) {
        throw new Error("The agent ended without submitting a review.");
      }
    } finally {
      sandbox?.close();
    }
  });
}
