import { describe, it, expect, beforeEach } from "vitest";
import { Store, type NormalizedMessage } from "../src/db/store.js";

const chat = "972501234567@s.whatsapp.net";
function msg(over: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return { id: "m1", chatJid: chat, senderJid: chat, fromMe: false, timestamp: 1_700_000_000, type: "text", text: "שלום", mediaPath: null, ...over };
}

let s: Store;
beforeEach(() => {
  s = new Store(":memory:");
  s.upsertChat({ jid: chat, name: "דנה כהן", isGroup: false, phone: "972501234567" });
});

describe("messages", () => {
  it("is idempotent on id", () => {
    s.saveMessage(msg());
    s.saveMessage(msg());
    expect(s.getMessages(chat)).toHaveLength(1);
  });
  it("updates text and edited flag on edit", () => {
    s.saveMessage(msg());
    s.saveMessage(msg({ text: "x2", edited: true }));
    const [m] = s.getMessages(chat);
    expect(m.text).toBe("x2");
    expect(m.edited).toBe(true);
  });
  it("marks deleted without losing the row", () => {
    s.saveMessage(msg());
    s.saveMessage(msg({ text: null, deleted: true }));
    const [m] = s.getMessages(chat);
    expect(m.deleted).toBe(true);
  });
  it("filters by date range ascending", () => {
    s.saveMessage(msg({ id: "a", timestamp: 100 }));
    s.saveMessage(msg({ id: "b", timestamp: 200 }));
    s.saveMessage(msg({ id: "c", timestamp: 300 }));
    expect(s.getMessages(chat, 150, 300).map((m) => m.id)).toEqual(["b", "c"]);
  });
  it("bumps chat lastMessageAt", () => {
    s.saveMessage(msg({ timestamp: 555 }));
    expect(s.getChat(chat)?.lastMessageAt).toBe(555);
  });
  it("creates an unknown chat on save", () => {
    s.saveMessage(msg({ chatJid: "1234@g.us", id: "g1" }));
    expect(s.getChat("1234@g.us")?.isGroup).toBe(true);
  });
  it("fills senderName from contacts", () => {
    s.upsertContact(chat, "דנה");
    s.saveMessage(msg());
    expect(s.getMessages(chat)[0].senderName).toBe("דנה");
  });
});

describe("status", () => {
  beforeEach(() => s.saveMessage(msg({ fromMe: true })));
  it("never moves backwards", () => {
    s.setStatus("m1", "read");
    s.setStatus("m1", "delivered");
    expect(s.getMessages(chat)[0].status).toBe("read");
  });
  it("failed does not override read", () => {
    s.setStatus("m1", "read");
    s.setStatus("m1", "failed");
    expect(s.getMessages(chat)[0].status).toBe("read");
  });
  it("failed from sent", () => {
    s.setStatus("m1", "sent");
    s.setStatus("m1", "failed");
    expect(s.getMessages(chat)[0].status).toBe("failed");
  });
});

describe("search", () => {
  beforeEach(() => {
    s.saveMessage(msg({ id: "1", text: "שלחתי לך את הכתובת אתמול", timestamp: 10 }));
    s.saveMessage(msg({ id: "2", text: "נתראה וביום שני", timestamp: 20 }));
    s.saveMessage(msg({ id: "3", text: "Meeting at Noon", timestamp: 30 }));
  });
  it("finds a word with attached hebrew prefix", () => {
    expect(s.search("כתובת", {}).map((m) => m.id)).toEqual(["1"]);
  });
  it("finds prefixed query", () => {
    expect(s.search("וביום", {}).map((m) => m.id)).toEqual(["2"]);
  });
  it("short query falls back to LIKE", () => {
    expect(s.search("כת", {}).map((m) => m.id)).toEqual(["1"]);
  });
  it("is case-insensitive for latin", () => {
    expect(s.search("noon", {}).map((m) => m.id)).toEqual(["3"]);
  });
  it("survives FTS syntax characters", () => {
    expect(() => s.search('a"b OR (', {})).not.toThrow();
  });
  it("filters by chat and date", () => {
    expect(s.search("שני", { from: 25 })).toHaveLength(0);
    expect(s.search("שני", { chatJid: "other@s.whatsapp.net" })).toHaveLength(0);
  });
  it("reflects edits in search", () => {
    s.saveMessage(msg({ id: "1", text: "טקסט חדש", edited: true }));
    expect(s.search("כתובת", {})).toHaveLength(0);
    expect(s.search("טקסט חדש", {})).toHaveLength(1);
  });
});

describe("chats", () => {
  it("finds both dana", () => {
    s.upsertChat({ jid: "972509999999@s.whatsapp.net", name: "דנה לוי", isGroup: false, phone: "972509999999" });
    expect(s.findChats("דנה").map((c) => c.name).sort()).toEqual(["דנה כהן", "דנה לוי"]);
  });
  it("finds by phone fragment", () => {
    expect(s.findChats("0123")).toHaveLength(1);
  });
  it("does not overwrite name with null", () => {
    s.upsertChat({ jid: chat, name: null, isGroup: false });
    expect(s.getChat(chat)?.name).toBe("דנה כהן");
  });
  it("falls back to contact name when chat has none", () => {
    s.upsertChat({ jid: "972508888888@s.whatsapp.net", isGroup: false });
    s.upsertContact("972508888888@s.whatsapp.net", "יוסי");
    expect(s.findChats("יוסי")).toHaveLength(1);
  });
  it("lists by recency", () => {
    s.upsertChat({ jid: "g@g.us", name: "קבוצה", isGroup: true });
    s.saveMessage(msg({ id: "x", timestamp: 1 }));
    s.saveMessage(msg({ id: "y", chatJid: "g@g.us", timestamp: 2 }));
    expect(s.listChats(10).map((c) => c.jid)).toEqual(["g@g.us", chat]);
  });
});

describe("aliases", () => {
  it("routes lid messages into the phone chat", () => {
    s.addAlias("123@lid", chat);
    s.saveMessage(msg({ id: "l1", chatJid: "123@lid" }));
    expect(s.getMessages(chat).map((m) => m.id)).toEqual(["l1"]);
    expect(s.getChat("123@lid")?.jid).toBe(chat);
  });
  it("merges a lid chat created before the alias was known", () => {
    s.saveMessage(msg({ id: "early", chatJid: "123@lid" }));
    s.addAlias("123@lid", chat);
    expect(s.getMessages(chat).map((m) => m.id)).toEqual(["early"]);
    expect(s.listChats(10).map((c) => c.jid)).toEqual([chat]);
  });
});

describe("send accounting", () => {
  it("counts only api sends", () => {
    s.saveMessage(msg({ id: "a", fromMe: true, timestamp: 100 }));
    s.saveMessage(msg({ id: "b", fromMe: true, timestamp: 200 }));
    s.markViaApi("b");
    expect(s.countSentSince(0)).toBe(1);
    expect(s.lastSentAt()).toBe(200);
  });
});

describe("lookups for the connection", () => {
  it("getText returns stored text or null", () => {
    s.saveMessage(msg({ text: "טקסט" }));
    expect(s.getText("m1")).toBe("טקסט");
    expect(s.getText("missing")).toBeNull();
  });
  it("getContactName follows aliases", () => {
    s.addAlias("9@lid", chat);
    s.upsertContact(chat, "דנה");
    expect(s.getContactName("9@lid")).toBe("דנה");
    expect(s.getContactName("x@s.whatsapp.net")).toBeNull();
  });
});
