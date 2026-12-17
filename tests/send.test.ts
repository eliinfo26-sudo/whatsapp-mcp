import { describe, it, expect, beforeEach } from "vitest";
import { Store } from "../src/db/store.js";
import { SendGuard } from "../src/send/guard.js";
import { sendText } from "../src/send/sender.js";
import type { WaClient } from "../src/wa/connection.js";

const jid = "972501234567@s.whatsapp.net";
let store: Store;
let clock: number;
let sleeps: number[];
let sent: Array<[string, string]>;
let presence: string[];
let fail: Error | null;
let n: number;

const wa: WaClient = {
  sendText: async (j, t) => {
    if (fail) throw fail;
    sent.push([j, t]);
    return `OUT${++n}`;
  },
  presence: async (_j, k) => void presence.push(k),
};
const deps = () => ({ store, guard: new SendGuard(store, () => clock), wa, sleep: async (ms: number) => void sleeps.push(ms) });

beforeEach(() => {
  store = new Store(":memory:");
  store.upsertChat({ jid, name: "דנה", isGroup: false, phone: "972501234567" });
  clock = 1_700_000_000_000;
  sleeps = [];
  sent = [];
  presence = [];
  fail = null;
  n = 0;
});

describe("sendText", () => {
  it("refuses an unknown chat", async () => {
    const r = await sendText(deps(), "972500000000@s.whatsapp.net", "hi");
    expect(r).toEqual({ ok: false, error: "השיחה לא נמצאה. השתמש ב-find_chat וקבל chat_id מדויק." });
    expect(sent).toHaveLength(0);
  });
  it("refuses empty text", async () => {
    expect(await sendText(deps(), jid, "   ")).toEqual({ ok: false, error: "ההודעה ריקה." });
  });
  it("refuses text over 4000 chars", async () => {
    expect(await sendText(deps(), jid, "א".repeat(4001))).toEqual({ ok: false, error: "ההודעה ארוכה מדי." });
  });
  it("types, sends and persists", async () => {
    const r = await sendText(deps(), jid, "hi");
    expect(r).toEqual({ ok: true, id: "OUT1" });
    expect(presence).toEqual(["composing", "paused"]);
    expect(sleeps).toEqual([1000]);
    const [m] = store.getMessages(jid);
    expect(m).toMatchObject({ id: "OUT1", fromMe: true, text: "hi", status: "sent" });
    expect(store.countSentSince(0)).toBe(1);
  });
  it("caps typing at 5 seconds", async () => {
    await sendText(deps(), jid, "x".repeat(500));
    expect(sleeps).toEqual([5000]);
  });
  it("enforces an 8 second gap", async () => {
    await sendText(deps(), jid, "1");
    clock += 5000;
    expect(await sendText(deps(), jid, "2")).toEqual({ ok: false, error: "נשלחה הודעה לפני פחות מ-8 שניות. נסה שוב בעוד רגע." });
    clock += 4000;
    expect((await sendText(deps(), jid, "3")).ok).toBe(true);
  });
  it("enforces 40 per 24 hours", async () => {
    for (let i = 0; i < 40; i++) {
      expect((await sendText(deps(), jid, `m${i}`)).ok).toBe(true);
      clock += 10_000;
    }
    expect(await sendText(deps(), jid, "41")).toEqual({ ok: false, error: "הגעת למכסת 40 הודעות ב-24 שעות." });
    clock += 24 * 3600 * 1000;
    expect((await sendText(deps(), jid, "next day")).ok).toBe(true);
  });
  it("reports a failed send and does not count it", async () => {
    fail = new Error("boom");
    expect(await sendText(deps(), jid, "hi")).toEqual({ ok: false, error: "השליחה נכשלה: boom" });
    expect(store.countSentSince(0)).toBe(0);
    expect(presence).toEqual(["composing", "paused"]);
  });
  it("sends to a group that exists", async () => {
    store.upsertChat({ jid: "1@g.us", name: "קבוצה", isGroup: true });
    expect((await sendText(deps(), "1@g.us", "hi")).ok).toBe(true);
  });
  it("accepts a lid alias of a known chat", async () => {
    store.addAlias("5@lid", jid);
    expect((await sendText(deps(), "5@lid", "hi")).ok).toBe(true);
    expect(sent[0][0]).toBe(jid);
  });
});

describe("concurrency", () => {
  it("refuses a second send while one is in flight", async () => {
    const d = deps();
    const [a, b] = await Promise.all([sendText(d, jid, "1"), sendText(d, jid, "2")]);
    expect(a.ok).toBe(true);
    expect(b).toEqual({ ok: false, error: "שליחה אחרת מתבצעת כרגע. נסה שוב בעוד רגע." });
    expect(sent).toHaveLength(1);
  });
});
