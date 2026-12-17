import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ChatRow, MessageRow, Store } from "../db/store.js";
import type { SendResult } from "../send/sender.js";
import type { ConnState } from "../wa/connection.js";
import { phoneOf } from "../wa/jid.js";

const TZ = "Asia/Jerusalem";

export type ToolDeps = {
  store: Store;
  send: (jid: string, text: string) => Promise<SendResult>;
  state: () => ConnState;
};

const fmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** unix seconds → "YYYY-MM-DD HH:mm" in Israel time */
export function formatLocal(ts: number): string {
  return fmt.format(new Date(ts * 1000)).slice(0, 16);
}

/** Offset (ms) of Israel time from UTC at the given instant. */
function offsetAt(utcMs: number): number {
  const p = fmt.format(new Date(utcMs)); // "YYYY-MM-DD HH:mm:ss"
  const [d, t] = p.split(" ");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi, s] = t.split(":").map(Number);
  return Date.UTC(y, mo - 1, da, h, mi, s) - Math.floor(utcMs / 1000) * 1000;
}

/** "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm[:ss]" in Israel time → unix seconds. Date-only `end` means end of that day. */
export function parseLocalDate(s: string, end: boolean): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s.trim());
  if (!m) throw new Error(`תאריך לא תקין: "${s}". השתמש בפורמט YYYY-MM-DD או YYYY-MM-DDTHH:mm`);
  const [, y, mo, d, h, mi, sec] = m;
  const dateOnly = h === undefined;
  const wall = Date.UTC(+y, +mo - 1, +d, dateOnly ? (end ? 23 : 0) : +h, dateOnly ? (end ? 59 : 0) : +mi, dateOnly ? (end ? 59 : 0) : +(sec ?? 0));
  // two passes handle DST boundaries
  let utc = wall - offsetAt(wall);
  utc = wall - offsetAt(utc);
  return Math.floor(utc / 1000);
}

function chatOut(c: ChatRow) {
  return {
    chat_id: c.jid,
    name: c.name ?? phoneOf(c.jid) ?? c.jid,
    phone: c.phone,
    is_group: c.isGroup,
    last_message_at: c.lastMessageAt ? formatLocal(c.lastMessageAt) : null,
  };
}

function msgOut(m: MessageRow) {
  return {
    time: formatLocal(m.timestamp),
    sender: m.fromMe ? "אני" : (m.senderName ?? (m.senderJid ? (phoneOf(m.senderJid) ?? m.senderJid) : null)),
    from_me: m.fromMe,
    type: m.type,
    text: m.text,
    ...(m.edited ? { edited: true } : {}),
    ...(m.deleted ? { deleted: true } : {}),
  };
}

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] });
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

function range(from?: string, to?: string) {
  return { from: from ? parseLocalDate(from, false) : undefined, to: to ? parseLocalDate(to, true) : undefined };
}

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const { store } = deps;
  const warning = () => {
    const s = deps.state().state;
    return s === "open" ? {} : { warning: `וואטסאפ לא מחובר כרגע (מצב: ${s}). ייתכן שחסרות הודעות חדשות.` };
  };
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    "get_status",
    { description: "WhatsApp connection status (open / qr / needs_qr / connecting / stopped).", annotations: read },
    async () => {
      const s = deps.state();
      return ok({ state: s.state, me: s.me, since: formatLocal(Math.floor(s.since / 1000)), detail: s.detail ?? null });
    },
  );

  server.registerTool(
    "list_chats",
    {
      description: "Most recent WhatsApp chats and groups, newest first. Times are Israel time.",
      inputSchema: { limit: z.number().int().min(1).max(200).optional() },
      annotations: read,
    },
    async ({ limit }) => ok({ ...warning(), chats: store.listChats(limit ?? 30).map(chatOut) }),
  );

  server.registerTool(
    "find_chat",
    {
      description:
        "Find chats or groups by name or phone number (e.g. 'דנה', '050-1234567'). Returns chat_id values to use with other tools. If several match, ask the user which one.",
      inputSchema: { query: z.string().min(1) },
      annotations: read,
    },
    async ({ query }) => ok(store.findChats(query).map(chatOut)),
  );

  server.registerTool(
    "search_messages",
    {
      description:
        "Full-text search in WhatsApp messages (Hebrew substring search). Optional chat_id and Israel-time date range (YYYY-MM-DD or YYYY-MM-DDTHH:mm). Newest first.",
      inputSchema: {
        query: z.string().min(1),
        chat_id: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: read,
    },
    async ({ query, chat_id, from, to, limit }) => {
      try {
        const r = range(from, to);
        const rows = store.search(query, { chatJid: chat_id, ...r, limit: limit ?? 50 });
        const names = new Map<string, string>();
        const nameOf = (jid: string) => {
          if (!names.has(jid)) {
            const c = store.getChat(jid);
            names.set(jid, c?.name ?? phoneOf(jid) ?? jid);
          }
          return names.get(jid)!;
        };
        return ok({
          ...warning(),
          messages: rows.map((m) => ({ chat_id: m.chatJid, chat_name: nameOf(m.chatJid), ...msgOut(m) })),
        });
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "get_messages",
    {
      description:
        "Messages of one chat or group in chronological order, for reading or summarizing. Optional Israel-time date range (YYYY-MM-DD or YYYY-MM-DDTHH:mm). Without a range returns the latest messages.",
      inputSchema: {
        chat_id: z.string(),
        from: z.string().optional(),
        to: z.string().optional(),
        limit: z.number().int().min(1).max(2000).optional(),
      },
      annotations: read,
    },
    async ({ chat_id, from, to, limit }) => {
      try {
        const chat = store.getChat(chat_id);
        if (!chat) return fail("השיחה לא נמצאה. השתמש ב-find_chat וקבל chat_id מדויק.");
        const r = range(from, to);
        const rows = store.getMessages(chat.jid, r.from, r.to, limit ?? 300);
        return ok({ ...warning(), chat: chatOut(chat), messages: rows.map(msgOut) });
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "send_message",
    {
      description:
        "Send a WhatsApp text message to ONE existing chat or group. Use ONLY after the user explicitly approved this exact text and this exact recipient in the conversation. " +
        "שלח רק אחרי שהמשתמש אישר במפורש את הנוסח ואת הנמען. Never use for bulk or repeated messages.",
      inputSchema: { chat_id: z.string(), text: z.string().min(1).max(4000) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ chat_id, text }) => {
      const s = deps.state().state;
      if (s !== "open") return fail(`וואטסאפ לא מחובר כרגע (מצב: ${s}).`);
      const r = await deps.send(chat_id, text);
      return r.ok ? ok({ sent: true, id: r.id }) : fail(r.error);
    },
  );
}
