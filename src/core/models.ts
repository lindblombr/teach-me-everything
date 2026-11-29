// Endpoint probe: connection check + model listing. Shared by the settings
// "Test & load models" button and providers' connect-error wording.

export type ProbeConfig = {
  kind: "anthropic" | "openai";
  baseUrl: string;
  apiKey: string;
};

/** One honest message for any fetch-level failure (DNS, refused, blocked…). */
export function connectError(url: string, e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  return new Error(
    `Can't open a connection to ${url} (${msg}). Check that the server is ` +
      `running, the host/port are right, and it is reachable from this machine.`
  );
}

/** GET the endpoint's model list. Works for OpenAI-compat (incl. Ollama) and Anthropic. */
export async function listModels(cfg: ProbeConfig): Promise<string[]> {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const url = cfg.kind === "anthropic" ? `${base}/v1/models` : `${base}/models`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (cfg.kind === "anthropic") {
    headers["x-api-key"] = cfg.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true";
  } else if (cfg.apiKey) {
    headers["authorization"] = `Bearer ${cfg.apiKey}`;
  }

  let res: Response;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    res = await fetch(url, { headers, signal: ctrl.signal });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(`Timed out after 15s opening ${url}. The host is unreachable (no route / firewall / wrong host) or the server is not responding.`);
    }
    throw connectError(url, e);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(
      `${res.status} ${res.statusText}${txt ? ` — ${txt.replace(/\s+/g, " ").slice(0, 160)}` : ""}. ` +
        `Usually a wrong base URL or a missing/invalid API key.`
    );
  }
  const j = await res.json().catch(() => null);
  const ids: string[] = [];
  for (const item of j?.data ?? j?.models ?? []) {
    const id = item?.id ?? item?.name;
    if (typeof id === "string") ids.push(id);
  }
  if (!ids.length) throw new Error(`Endpoint answered, but no models were listed at ${url}`);
  return ids.sort();
}
