// The "widget doctor": one-shot model call that repairs a widget which
// failed its acceptance harness. Lives in the app layer because it needs
// settings + the secret store; core/widgets.ts holds the framework-free logic.

import { doctorWidget } from "../core/widgets";
import { streamChat } from "../core/providers";
import { setTraceCtx } from "../core/trace";
import { loadSettings, modelConfig } from "./settings";

export async function fixWidget(html: string, issues: string[]): Promise<string | null> {
  const s = loadSettings();
  if (!s.model.trim()) return null; // no model configured → nothing to ask
  const cfg = await modelConfig(s);
  // the streamChat tape marks these calls as doctor rounds, tagged with the
  // same session/turn as the failing widget they are repairing
  setTraceCtx({ kind: "doctor" });
  return doctorWidget(html, issues, async (system, user) => {
    let text = "";
    const res = await streamChat(
      cfg,
      system,
      [{ role: "user", parts: [{ type: "text", text: user }], meta: { ts: Date.now() } }],
      [],
      { onText: (c) => (text += c) },
      AbortSignal.timeout(90_000)
    );
    if (res.stop === "aborted" || (res.stop === "error" && !text)) return "";
    return text;
  });
}
