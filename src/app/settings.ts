// App-level settings (non-secret) + secret lookup by endpoint.

import { secrets } from "../core/secrets";
import type { ModelConfig, ProviderKind } from "../core/types";

export type Settings = {
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  extraBody?: Record<string, unknown>;
  /** base URL for /api/search + /api/fetch sidecar; empty = same origin */
  apiBase: string;
};

export const PRESETS: Record<string, Settings> = {
  ollama: { kind: "openai", baseUrl: "http://localhost:11434/v1", model: "qwen3:4b", apiBase: "", extraBody: { think: false } },
  anthropic: { kind: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5", apiBase: "" },
  openai: { kind: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o", apiBase: "" },
  custom: { kind: "openai", baseUrl: "http://bigmac.local:8001/v1", model: "", apiBase: "" },
};

const SKEY = "tme.settings.v1";

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SKEY);
    if (raw) return { ...PRESETS.ollama, ...(JSON.parse(raw) as Settings) };
  } catch {
    /* fall through */
  }
  return { ...PRESETS.ollama };
}

export function saveSettings(s: Settings) {
  localStorage.setItem(SKEY, JSON.stringify(s));
}

const secretKey = (baseUrl: string) => `key.${baseUrl}`;

export async function getApiKey(s: Settings): Promise<string> {
  return (await secrets.get(secretKey(s.baseUrl))) ?? "";
}
export async function setApiKey(s: Settings, value: string): Promise<void> {
  if (value) await secrets.set(secretKey(s.baseUrl), value);
  else await secrets.del(secretKey(s.baseUrl));
}

export async function modelConfig(s: Settings): Promise<ModelConfig> {
  return {
    kind: s.kind,
    baseUrl: s.baseUrl,
    apiKey: await getApiKey(s),
    model: s.model,
    temperature: s.temperature,
    maxTokens: s.maxTokens,
    extraBody: s.extraBody,
  };
}
