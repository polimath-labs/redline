import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogle } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import { createOpenCode } from "@opencode/ai-sdk-provider";
import { createGateway, type LanguageModel } from "ai";

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

// The provider in `provider/model` picks the SDK, and each SDK reads its own key.
const providers: Record<string, (model: string, sessionId: string) => LanguageModel> = {
  // Go bills the Go subscription and requires a session id.
  "opencode-go"(model, sessionId) {
    const opencode = createOpenCode({ apiKey: env("OPENCODE_API_KEY"), sessionId });
    return opencode.go(model);
  },

  // The session id keeps the prompt cache warm across steps.
  opencode(model, sessionId) {
    const opencode = createOpenCode({ apiKey: env("OPENCODE_API_KEY"), sessionId });
    return opencode(model);
  },

  anthropic(model) {
    const anthropic = createAnthropic({ apiKey: env("ANTHROPIC_API_KEY") });
    return anthropic(model);
  },

  openai(model) {
    const openai = createOpenAI({ apiKey: env("OPENAI_API_KEY") });
    return openai(model);
  },

  google(model) {
    const google = createGoogle({ apiKey: env("GOOGLE_GENERATIVE_AI_API_KEY") });
    return google(model);
  },

  openrouter(model) {
    const openrouter = createOpenAICompatible({
      name: "openrouter",
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: env("OPENROUTER_API_KEY"),
      includeUsage: true,
    });
    return openrouter(model);
  },

  vercel(model) {
    const gateway = createGateway({ apiKey: env("AI_GATEWAY_API_KEY") });
    return gateway(model);
  },

  xai(model) {
    const xai = createXai({ apiKey: env("XAI_API_KEY") });
    return xai(model);
  },

  groq(model) {
    const groq = createGroq({ apiKey: env("GROQ_API_KEY") });
    return groq(model);
  },

  deepseek(model) {
    const deepseek = createDeepSeek({ apiKey: env("DEEPSEEK_API_KEY") });
    return deepseek(model);
  },

  "openai-compatible"(model) {
    const compatible = createOpenAICompatible({
      name: "openai-compatible",
      baseURL: env("OPENAI_BASE_URL"),
      apiKey: process.env.OPENAI_API_KEY?.trim() || "unused",
      includeUsage: true,
    });
    return compatible(model);
  },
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
