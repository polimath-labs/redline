import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import { createOpenCode } from "@opencode/ai-sdk-provider";
import type { LanguageModel } from "ai";

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

// The provider in `provider/model` picks the SDK, and each SDK reads its own key.
const providers: Record<string, (model: string, sessionId: string) => LanguageModel> = {
  // Go bills the Go subscription and requires a session id.
  "opencode-go": (model, sessionId) => createOpenCode({ apiKey: env("OPENCODE_API_KEY"), sessionId }).go(model),
  // The session id keeps the prompt cache warm across steps.
  opencode: (model, sessionId) => createOpenCode({ apiKey: env("OPENCODE_API_KEY"), sessionId })(model),
  anthropic: (model) => createAnthropic({ apiKey: env("ANTHROPIC_API_KEY") })(model),
  openai: (model) => createOpenAI({ apiKey: env("OPENAI_API_KEY") })(model),
  google: (model) => createGoogleGenerativeAI({ apiKey: env("GOOGLE_GENERATIVE_AI_API_KEY") })(model),
  openrouter: (model) =>
    createOpenAICompatible({ name: "openrouter", baseURL: "https://openrouter.ai/api/v1", apiKey: env("OPENROUTER_API_KEY") })(model),
  xai: (model) => createXai({ apiKey: env("XAI_API_KEY") })(model),
  groq: (model) => createGroq({ apiKey: env("GROQ_API_KEY") })(model),
  deepseek: (model) => createDeepSeek({ apiKey: env("DEEPSEEK_API_KEY") })(model),
  "openai-compatible": (model) =>
    createOpenAICompatible({ name: "openai-compatible", baseURL: env("OPENAI_BASE_URL"), apiKey: process.env.OPENAI_API_KEY?.trim() || "unused" })(model),
};

export function resolveModel(spec: string, sessionId: string): LanguageModel {
  const [provider = "", ...rest] = spec.trim().split("/");
  const model = rest.join("/");
  const create = providers[provider];
  if (!create || !model) {
    throw new Error(`Invalid model "${spec}". Use provider/model with one of: ${Object.keys(providers).join(", ")}.`);
  }
  return create(model, sessionId);
}
