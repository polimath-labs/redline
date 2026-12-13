import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import type { LanguageModel } from "ai";

function requireKey(envVar: string, provider: string) {
  const apiKey = process.env[envVar]?.trim();
  if (!apiKey) throw new Error(`Missing ${envVar} for provider "${provider}".`);
  return apiKey;
}

export function resolveModel(spec: string): LanguageModel {
  const trimmed = spec.trim();
  const separator = trimmed.indexOf("/");
  if (separator <= 0 || separator === trimmed.length - 1) {
    throw new Error(`Invalid model "${spec}". Use provider/model format.`);
  }
  const provider = trimmed.slice(0, separator);
  const model = trimmed.slice(separator + 1);

  switch (provider) {
    case "opencode-go":
      return createOpenAICompatible({
        name: "opencode-go",
        baseURL: "https://opencode.ai/zen/go/v1",
        apiKey: requireKey("OPENCODE_API_KEY", provider),
      })(model);
    case "opencode":
      return createOpenAICompatible({
        name: "opencode",
        baseURL: "https://opencode.ai/zen/v1",
        apiKey: requireKey("OPENCODE_API_KEY", provider),
      })(model);
    case "anthropic":
      return createAnthropic({ apiKey: requireKey("ANTHROPIC_API_KEY", provider) })(model);
    case "openai":
      return createOpenAI({ apiKey: requireKey("OPENAI_API_KEY", provider) })(model);
    case "google":
      return createGoogleGenerativeAI({ apiKey: requireKey("GOOGLE_GENERATIVE_AI_API_KEY", provider) })(model);
    case "openrouter":
      return createOpenAICompatible({
        name: "openrouter",
        baseURL: "https://openrouter.ai/api/v1",
        apiKey: requireKey("OPENROUTER_API_KEY", provider),
      })(model);
    case "xai":
      return createXai({ apiKey: requireKey("XAI_API_KEY", provider) })(model);
    case "groq":
      return createGroq({ apiKey: requireKey("GROQ_API_KEY", provider) })(model);
    case "deepseek":
      return createDeepSeek({ apiKey: requireKey("DEEPSEEK_API_KEY", provider) })(model);
    case "openai-compatible": {
      const baseURL = process.env.OPENAI_BASE_URL?.trim();
      if (!baseURL) throw new Error('Missing OPENAI_BASE_URL for provider "openai-compatible".');
      return createOpenAICompatible({
        name: "openai-compatible",
        baseURL,
        apiKey: process.env.OPENAI_API_KEY?.trim() || "unused",
      })(model);
    }
    default:
      throw new Error(
        `Unsupported provider "${provider}". Use one of: opencode-go, opencode, anthropic, openai, google, openrouter, xai, groq, deepseek, openai-compatible.`,
      );
  }
}
