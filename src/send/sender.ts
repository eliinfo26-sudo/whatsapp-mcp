import type { Store } from "../db/store.js";
import type { WaClient } from "../wa/connection.js";
import type { SendGuard } from "./guard.js";

export type SendDeps = {
  store: Store;
  guard: SendGuard;
  wa: WaClient;
  sleep: (ms: number) => Promise<void>;
};

export type SendResult = { ok: true; id: string } | { ok: false; error: string };

const MAX_LEN = 4000;

export function typingMs(text: string): number {
  return Math.min(Math.max(text.length * 40, 1000), 5000);
}

export async function sendText(deps: SendDeps, jid: string, text: string): Promise<SendResult> {
  if (!text.trim()) return { ok: false, error: "ההודעה ריקה." };
  if (text.length > MAX_LEN) return { ok: false, error: "ההודעה ארוכה מדי." };
  const g = deps.guard.check(jid);
  if (!g.ok) return g;
  const target = g.chat.jid;
  deps.guard.inFlight = true;
  try {
    let id: string;
    try {
      await deps.wa.presence(target, "composing");
      await deps.sleep(typingMs(text));
    } finally {
      await deps.wa.presence(target, "paused").catch(() => undefined);
    }
    try {
      id = await deps.wa.sendText(target, text);
    } catch (err) {
      return { ok: false, error: `השליחה נכשלה: ${(err as Error).message}` };
    }
    deps.store.saveMessage({
      id,
      chatJid: target,
      senderJid: null,
      fromMe: true,
      timestamp: deps.guard.nowSeconds(),
      type: "text",
      text,
      mediaPath: null,
    });
    deps.store.markViaApi(id);
    deps.store.setStatus(id, "sent");
    return { ok: true, id };
  } finally {
    deps.guard.inFlight = false;
  }
}
