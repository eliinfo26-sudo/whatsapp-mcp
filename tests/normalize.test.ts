import { describe, it, expect } from "vitest";
import { normalize, aliasPairs } from "../src/wa/normalize.js";
import { isGroup, phoneOf } from "../src/wa/jid.js";

const dm = "972501234567@s.whatsapp.net";
const key = (over: object = {}) => ({ remoteJid: dm, fromMe: false, id: "ID1", ...over });
const base = (message: object, k: object = {}) => ({ key: key(k), messageTimestamp: 1700000000, message }) as any;

describe("normalize", () => {
  it("plain conversation", () => {
    expect(normalize(base({ conversation: "היי" }))).toEqual({
      id: "ID1", chatJid: dm, senderJid: dm, fromMe: false, timestamp: 1700000000, type: "text", text: "היי", mediaPath: null,
    });
  });
  it("extended text", () => {
    expect(normalize(base({ extendedTextMessage: { text: "link https://x" } }))?.text).toBe("link https://x");
  });
  it("image with caption", () => {
    const n = normalize(base({ imageMessage: { caption: "תמונה" } }));
    expect(n?.type).toBe("image");
    expect(n?.text).toBe("תמונה");
  });
  it("document with caption wrapper", () => {
    const n = normalize(base({ documentWithCaptionMessage: { message: { documentMessage: { caption: "חשבונית", fileName: "a.pdf" } } } }));
    expect(n?.type).toBe("document");
    expect(n?.text).toBe("חשבונית");
  });
  it("document without caption uses file name", () => {
    expect(normalize(base({ documentMessage: { fileName: "a.pdf" } }))?.text).toBe("a.pdf");
  });
  it("ephemeral wrapping text", () => {
    expect(normalize(base({ ephemeralMessage: { message: { conversation: "נעלם" } } }))?.text).toBe("נעלם");
  });
  it("location", () => {
    const n = normalize(base({ locationMessage: { degreesLatitude: 32.1, degreesLongitude: 34.8, name: "בית" } }));
    expect(n?.type).toBe("location");
    expect(n?.text).toContain("32.1");
  });
  it("edit protocol message targets original id", () => {
    const n = normalize(base({ protocolMessage: { type: 14, key: { id: "ORIG", remoteJid: dm }, editedMessage: { conversation: "מתוקן" } } }));
    expect(n).toMatchObject({ id: "ORIG", text: "מתוקן", edited: true, chatJid: dm });
  });
  it("edited wrapper", () => {
    const n = normalize(base({ editedMessage: { message: { protocolMessage: { type: 14, key: { id: "ORIG" }, editedMessage: { conversation: "v2" } } } } }));
    expect(n).toMatchObject({ id: "ORIG", text: "v2", edited: true });
  });
  it("revoke", () => {
    const n = normalize(base({ protocolMessage: { type: 0, key: { id: "ORIG", remoteJid: dm } } }));
    expect(n).toMatchObject({ id: "ORIG", deleted: true, text: null });
  });
  it("other protocol messages are ignored", () => {
    expect(normalize(base({ protocolMessage: { type: 3 } }))).toBeNull();
  });
  it("status broadcast is ignored", () => {
    expect(normalize(base({ conversation: "x" }, { remoteJid: "status@broadcast" }))).toBeNull();
  });
  it("reactions are ignored", () => {
    expect(normalize(base({ reactionMessage: { text: "👍" } }))).toBeNull();
  });
  it("no message content is ignored", () => {
    expect(normalize({ key: key(), messageTimestamp: 1 } as any)).toBeNull();
  });
  it("group message uses participant as sender", () => {
    const n = normalize(base({ conversation: "x" }, { remoteJid: "123@g.us", participant: dm }));
    expect(n?.senderJid).toBe(dm);
    expect(n?.chatJid).toBe("123@g.us");
  });
  it("from me has null sender", () => {
    expect(normalize(base({ conversation: "x" }, { fromMe: true }))?.senderJid).toBeNull();
  });
  it("timestamp given as Long-like object", () => {
    const m = base({ conversation: "x" });
    m.messageTimestamp = { toNumber: () => 42 };
    expect(normalize(m)?.timestamp).toBe(42);
  });
  it("unknown content type becomes other", () => {
    expect(normalize(base({ pollCreationMessageV3: { name: "סקר" } }))?.type).toBe("other");
  });
});

describe("aliasPairs", () => {
  it("yields lid/pn pair from remoteJidAlt", () => {
    expect(aliasPairs(base({ conversation: "x" }, { remoteJid: "111@lid", remoteJidAlt: dm }))).toEqual([["111@lid", dm]]);
  });
  it("yields pair when pn is primary and lid alt", () => {
    expect(aliasPairs(base({ conversation: "x" }, { remoteJidAlt: "111@lid" }))).toEqual([["111@lid", dm]]);
  });
  it("yields participant pair", () => {
    expect(aliasPairs(base({ conversation: "x" }, { remoteJid: "1@g.us", participant: "222@lid", participantAlt: "972500000000@s.whatsapp.net" })))
      .toEqual([["222@lid", "972500000000@s.whatsapp.net"]]);
  });
  it("none when no alt", () => {
    expect(aliasPairs(base({ conversation: "x" }))).toEqual([]);
  });
});

describe("jid helpers", () => {
  it("isGroup", () => {
    expect(isGroup("1@g.us")).toBe(true);
    expect(isGroup(dm)).toBe(false);
  });
  it("phoneOf strips device suffix", () => {
    expect(phoneOf("972501234567:3@s.whatsapp.net")).toBe("972501234567");
    expect(phoneOf("111@lid")).toBeNull();
  });
});
