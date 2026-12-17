import { normalizeMessageContent, type proto } from "baileys";
import type { MessageType, NormalizedMessage } from "../db/store.js";
import { bareJid, isLid } from "./jid.js";

const REVOKE = 0;
const MESSAGE_EDIT = 14;

type Msg = proto.IWebMessageInfo & {
  key: proto.IMessageKey & { remoteJidAlt?: string; participantAlt?: string };
};

function toNumber(ts: unknown): number {
  if (typeof ts === "number") return ts;
  if (ts && typeof (ts as { toNumber?: () => number }).toNumber === "function") {
    return (ts as { toNumber: () => number }).toNumber();
  }
  return Number(ts ?? 0);
}

function describe(content: proto.IMessage): { type: MessageType; text: string | null } {
  if (content.conversation != null) return { type: "text", text: content.conversation };
  if (content.extendedTextMessage) return { type: "text", text: content.extendedTextMessage.text ?? null };
  if (content.imageMessage) return { type: "image", text: content.imageMessage.caption || null };
  if (content.videoMessage) return { type: "video", text: content.videoMessage.caption || null };
  if (content.documentMessage) {
    const d = content.documentMessage;
    return { type: "document", text: d.caption || d.fileName || null };
  }
  if (content.audioMessage) return { type: "audio", text: null };
  if (content.stickerMessage) return { type: "sticker", text: null };
  if (content.locationMessage) {
    const l = content.locationMessage;
    const where = [l.name, l.address].filter(Boolean).join(", ");
    return { type: "location", text: `${l.degreesLatitude},${l.degreesLongitude}${where ? " " + where : ""}` };
  }
  if (content.contactMessage) return { type: "contact", text: content.contactMessage.displayName ?? null };
  if (content.contactsArrayMessage) return { type: "contact", text: content.contactsArrayMessage.displayName ?? null };
  return { type: "other", text: null };
}

export function normalize(msg: Msg): NormalizedMessage | null {
  const chatJid = msg.key?.remoteJid;
  if (!chatJid || chatJid === "status@broadcast" || !msg.message) return null;
  const content = normalizeMessageContent(msg.message);
  if (!content) return null;
  if (content.reactionMessage) return null;
  if (content.senderKeyDistributionMessage && Object.keys(content).length === 1) return null;

  const fromMe = !!msg.key.fromMe;
  const base = {
    chatJid,
    senderJid: fromMe ? null : bareJid(msg.key.participant || chatJid),
    fromMe,
    timestamp: toNumber(msg.messageTimestamp),
    mediaPath: null,
  };

  const proto = content.protocolMessage;
  if (proto) {
    const target = proto.key?.id;
    if (!target) return null;
    if (proto.type === MESSAGE_EDIT && proto.editedMessage) {
      const d = describe(normalizeMessageContent(proto.editedMessage) ?? {});
      return { ...base, id: target, type: d.type, text: d.text, edited: true };
    }
    if (proto.type === REVOKE) {
      return { ...base, id: target, type: "other", text: null, deleted: true };
    }
    return null;
  }

  if (!msg.key.id) return null;
  const d = describe(content);
  return { ...base, id: msg.key.id, type: d.type, text: d.text };
}

/** [lid, phoneJid] pairs the message key reveals. */
export function aliasPairs(msg: Msg): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const pair = (a?: string | null, b?: string | null) => {
    if (!a || !b) return;
    const [x, y] = [bareJid(a), bareJid(b)];
    if (isLid(x) && !isLid(y)) out.push([x, y]);
    else if (isLid(y) && !isLid(x)) out.push([y, x]);
  };
  pair(msg.key.remoteJid, msg.key.remoteJidAlt);
  pair(msg.key.participant, msg.key.participantAlt);
  return out;
}
