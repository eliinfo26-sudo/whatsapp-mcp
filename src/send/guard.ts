import type { ChatRow, Store } from "../db/store.js";

export const MIN_GAP_S = 8;
export const DAILY_CAP = 40;

export type GuardResult = { ok: true; chat: ChatRow } | { ok: false; error: string };

export class SendGuard {
  inFlight = false;

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  check(jid: string): GuardResult {
    if (this.inFlight) return { ok: false, error: "שליחה אחרת מתבצעת כרגע. נסה שוב בעוד רגע." };
    const chat = this.store.getChat(jid);
    if (!chat) return { ok: false, error: "השיחה לא נמצאה. השתמש ב-find_chat וקבל chat_id מדויק." };
    const now = this.nowSeconds();
    const last = this.store.lastSentAt();
    if (last !== null && now - last < MIN_GAP_S) {
      return { ok: false, error: "נשלחה הודעה לפני פחות מ-8 שניות. נסה שוב בעוד רגע." };
    }
    if (this.store.countSentSince(now - 24 * 3600 + 1) >= DAILY_CAP) {
      return { ok: false, error: "הגעת למכסת 40 הודעות ב-24 שעות." };
    }
    return { ok: true, chat };
  }
}
