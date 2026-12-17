import { describe, it, expect, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/db/store.js";
import { registerTools, parseLocalDate, formatLocal } from "../src/mcp/tools.js";
import type { ConnState } from "../src/wa/connection.js";

const dana1 = "972501111111@s.whatsapp.net";
const dana2 = "972502222222@s.whatsapp.net";
let store: Store;
let state: ConnState;
let sends: Array<[string, string]>;
let client: Client;

// 2026-12-10 12:00 Jerusalem = 10:00 UTC
const T = Date.UTC(2026, 11, 10, 10, 0, 0) / 1000;

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { isError: !!r.isError, text: r.content[0].text, json: () => JSON.parse(r.content[0].text) };
}

beforeEach(async () => {
  store = new Store(":memory:");
  store.upsertChat({ jid: dana1, name: "דנה כהן", isGroup: false, phone: "972501111111" });
  store.upsertChat({ jid: dana2, name: "דנה לוי", isGroup: false, phone: "972502222222" });
  store.upsertChat({ jid: "1@g.us", name: "ועד הבית", isGroup: true });
  store.saveMessage({ id: "a", chatJid: "1@g.us", senderJid: dana1, fromMe: false, timestamp: T - 86400 * 3, type: "text", text: "ישן", mediaPath: null });
  store.saveMessage({ id: "b", chatJid: "1@g.us", senderJid: dana1, fromMe: false, timestamp: T, type: "text", text: "חדש על הכתובת", mediaPath: null });
  store.upsertContact(dana1, "דנה כהן");
  state = { state: "open", qr: null, since: 0, me: "972509999999@s.whatsapp.net" };
  sends = [];
  const server = new McpServer({ name: "whatsapp", version: "0.1.0" });
  registerTools(server, {
    store,
    state: () => state,
    send: async (jid, text) => {
      sends.push([jid, text]);
      return { ok: true, id: "X" };
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
});

describe("dates", () => {
  it("parses a date-only start in Jerusalem time", () => {
    expect(parseLocalDate("2026-12-10", false)).toBe(Date.UTC(2026, 11, 9, 22, 0, 0) / 1000);
  });
  it("date-only end covers the whole day", () => {
    expect(parseLocalDate("2026-12-10", true)).toBe(Date.UTC(2026, 11, 10, 21, 59, 59) / 1000);
  });
  it("parses date-time", () => {
    expect(parseLocalDate("2026-12-10T12:00", false)).toBe(T);
  });
  it("handles summer time", () => {
    expect(parseLocalDate("2026-07-01T12:00", false)).toBe(Date.UTC(2026, 6, 1, 9, 0, 0) / 1000);
  });
  it("rejects garbage", () => {
    expect(() => parseLocalDate("yesterday", false)).toThrow();
  });
  it("formats local", () => {
    expect(formatLocal(T)).toBe("2026-12-10 12:00");
  });
});

describe("tools", () => {
  it("lists six tools with annotations", async () => {
    const { tools } = await client.listTools();
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(by).sort()).toEqual(["find_chat", "get_messages", "get_status", "list_chats", "search_messages", "send_message"]);
    expect(by.send_message.annotations?.destructiveHint).toBe(true);
    expect(by.send_message.annotations?.readOnlyHint).toBe(false);
    expect(by.search_messages.annotations?.readOnlyHint).toBe(true);
  });
  it("get_status", async () => {
    expect((await call("get_status")).json()).toMatchObject({ state: "open", me: "972509999999@s.whatsapp.net" });
  });
  it("find_chat returns both danas", async () => {
    const r = (await call("find_chat", { query: "דנה" })).json();
    expect(r.map((c: { chat_id: string }) => c.chat_id).sort()).toEqual([dana1, dana2]);
    expect(r[0]).toHaveProperty("is_group", false);
  });
  it("list_chats puts recent first", async () => {
    expect((await call("list_chats", { limit: 1 })).json().chats[0]).toMatchObject({ chat_id: "1@g.us", name: "ועד הבית" });
  });
  it("get_messages respects the date range", async () => {
    const r = (await call("get_messages", { chat_id: "1@g.us", from: "2026-12-10" })).json();
    expect(r.messages.map((m: { text: string }) => m.text)).toEqual(["חדש על הכתובת"]);
    expect(r.messages[0]).toMatchObject({ time: "2026-12-10 12:00", sender: "דנה כהן", from_me: false, type: "text" });
  });
  it("get_messages unknown chat is an error", async () => {
    const r = await call("get_messages", { chat_id: "nope@s.whatsapp.net" });
    expect(r.isError).toBe(true);
  });
  it("bad date is an error, not a crash", async () => {
    const r = await call("get_messages", { chat_id: "1@g.us", from: "אתמול" });
    expect(r.isError).toBe(true);
  });
  it("search_messages finds and names the chat", async () => {
    const r = (await call("search_messages", { query: "כתובת" })).json();
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]).toMatchObject({ chat_id: "1@g.us", chat_name: "ועד הבית" });
  });
  it("read tools warn when disconnected", async () => {
    state = { ...state, state: "needs_qr" };
    expect((await call("search_messages", { query: "כתובת" })).json().warning).toContain("needs_qr");
  });
  it("send_message refuses when disconnected", async () => {
    state = { ...state, state: "needs_qr" };
    const r = await call("send_message", { chat_id: dana1, text: "hi" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("וואטסאפ לא מחובר כרגע (מצב: needs_qr).");
    expect(sends).toHaveLength(0);
  });
  it("send_message sends once", async () => {
    const r = await call("send_message", { chat_id: dana1, text: "הפגישה זזה ל-10" });
    expect(r.isError).toBe(false);
    expect(sends).toEqual([[dana1, "הפגישה זזה ל-10"]]);
  });
});
