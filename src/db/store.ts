import Database from "better-sqlite3";

export type MessageType =
  | "text"
  | "image"
  | "document"
  | "audio"
  | "video"
  | "sticker"
  | "location"
  | "contact"
  | "other";

export type NormalizedMessage = {
  id: string;
  chatJid: string;
  senderJid: string | null;
  fromMe: boolean;
  /** unix seconds */
  timestamp: number;
  type: MessageType;
  text: string | null;
  mediaPath: string | null;
  edited?: boolean;
  deleted?: boolean;
};

export type Status = "pending" | "sent" | "delivered" | "read" | "failed";

export type ChatRow = {
  jid: string;
  name: string | null;
  isGroup: boolean;
  phone: string | null;
  lastMessageAt: number | null;
};

export type MessageRow = Omit<NormalizedMessage, "edited" | "deleted"> & {
  edited: boolean;
  deleted: boolean;
  senderName: string | null;
  status: Status;
};

const RANK: Record<Status, number> = { pending: 0, sent: 1, delivered: 2, read: 3, failed: -1 };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  phone TEXT,
  last_message_at INTEGER
);
CREATE TABLE IF NOT EXISTS contacts (jid TEXT PRIMARY KEY, name TEXT);
CREATE TABLE IF NOT EXISTS aliases (alias TEXT PRIMARY KEY, canonical TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  chat_jid TEXT NOT NULL,
  sender_jid TEXT,
  from_me INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  text TEXT,
  media_path TEXT,
  edited INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  via_api INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_jid, ts);
CREATE INDEX IF NOT EXISTS messages_api_ts ON messages(via_api, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text, content='messages', content_rowid='rowid', tokenize='trigram case_sensitive 0'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`;

const CHAT_COLS = `c.jid AS jid, COALESCE(c.name, ct.name) AS name, c.is_group AS isGroup,
  c.phone AS phone, c.last_message_at AS lastMessageAt`;
const CHAT_FROM = `chats c LEFT JOIN contacts ct ON ct.jid = c.jid`;

const MSG_COLS = `m.id AS id, m.chat_jid AS chatJid, m.sender_jid AS senderJid, m.from_me AS fromMe,
  m.ts AS timestamp, m.type AS type, m.text AS text, m.media_path AS mediaPath, m.edited AS edited,
  m.deleted AS deleted, m.status AS status, ct.name AS senderName`;
const MSG_FROM = `messages m LEFT JOIN contacts ct ON ct.jid = m.sender_jid`;

type RawChat = Omit<ChatRow, "isGroup"> & { isGroup: number };
type RawMsg = Omit<MessageRow, "fromMe" | "edited" | "deleted"> & { fromMe: number; edited: number; deleted: number };

function toChat(r: RawChat | undefined): ChatRow | null {
  return r ? { ...r, isGroup: !!r.isGroup } : null;
}
function toMsg(r: RawMsg): MessageRow {
  return { ...r, fromMe: !!r.fromMe, edited: !!r.edited, deleted: !!r.deleted };
}

/** Build search variants for a phone-ish query: "050-123" -> ["050123", "97250123"]. */
function phoneVariants(q: string): string[] {
  const digits = q.replace(/[\s\-+()]/g, "");
  if (!/^\d+$/.test(digits)) return [];
  const out = [digits];
  if (digits.startsWith("0")) out.push("972" + digits.slice(1));
  return out;
}

export class Store {
  readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
  }

  canonical(jid: string): string {
    const r = this.db.prepare("SELECT canonical FROM aliases WHERE alias = ?").get(jid) as
      | { canonical: string }
      | undefined;
    return r?.canonical ?? jid;
  }

  upsertChat(c: { jid: string; name?: string | null; isGroup: boolean; phone?: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO chats (jid, name, is_group, phone) VALUES (@jid, @name, @isGroup, @phone)
         ON CONFLICT(jid) DO UPDATE SET
           name = COALESCE(excluded.name, chats.name),
           phone = COALESCE(excluded.phone, chats.phone)`,
      )
      .run({ jid: this.canonical(c.jid), name: c.name ?? null, isGroup: c.isGroup ? 1 : 0, phone: c.phone ?? null });
  }

  upsertContact(jid: string, name: string | null): void {
    this.db
      .prepare(
        `INSERT INTO contacts (jid, name) VALUES (?, ?)
         ON CONFLICT(jid) DO UPDATE SET name = COALESCE(excluded.name, contacts.name)`,
      )
      .run(this.canonical(jid), name);
  }

  addAlias(aliasJid: string, canonicalJid: string): void {
    if (aliasJid === canonicalJid) return;
    const tx = this.db.transaction(() => {
      this.db.prepare("INSERT OR REPLACE INTO aliases (alias, canonical) VALUES (?, ?)").run(aliasJid, canonicalJid);
      const old = this.db.prepare("SELECT * FROM chats WHERE jid = ?").get(aliasJid) as
        | { name: string | null; is_group: number; phone: string | null; last_message_at: number | null }
        | undefined;
      if (old) {
        this.db
          .prepare(
            `INSERT INTO chats (jid, name, is_group, phone, last_message_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(jid) DO UPDATE SET
               name = COALESCE(chats.name, excluded.name),
               last_message_at = MAX(COALESCE(chats.last_message_at, 0), COALESCE(excluded.last_message_at, 0))`,
          )
          .run(canonicalJid, old.name, old.is_group, old.phone, old.last_message_at);
        this.db.prepare("DELETE FROM chats WHERE jid = ?").run(aliasJid);
      }
      this.db.prepare("UPDATE messages SET chat_jid = ? WHERE chat_jid = ?").run(canonicalJid, aliasJid);
      this.db.prepare("UPDATE messages SET sender_jid = ? WHERE sender_jid = ?").run(canonicalJid, aliasJid);
      const contact = this.db.prepare("SELECT name FROM contacts WHERE jid = ?").get(aliasJid) as
        | { name: string | null }
        | undefined;
      if (contact) {
        this.db.prepare("DELETE FROM contacts WHERE jid = ?").run(aliasJid);
        this.upsertContact(canonicalJid, contact.name);
      }
    });
    tx();
  }

  saveMessage(m: NormalizedMessage): void {
    const chatJid = this.canonical(m.chatJid);
    const senderJid = m.senderJid ? this.canonical(m.senderJid) : null;
    const tx = this.db.transaction(() => {
      this.db
        .prepare(`INSERT INTO chats (jid, is_group) VALUES (?, ?) ON CONFLICT(jid) DO NOTHING`)
        .run(chatJid, chatJid.endsWith("@g.us") ? 1 : 0);
      this.db
        .prepare(
          `INSERT INTO messages (id, chat_jid, sender_jid, from_me, ts, type, text, media_path, edited, deleted, status)
           VALUES (@id, @chatJid, @senderJid, @fromMe, @ts, @type, @text, @mediaPath, @edited, @deleted, @status)
           ON CONFLICT(id) DO UPDATE SET
             deleted = MAX(messages.deleted, excluded.deleted),
             text = CASE
               WHEN excluded.deleted = 1 THEN messages.text
               WHEN excluded.edited = 1 THEN excluded.text
               WHEN messages.edited = 1 THEN messages.text
               ELSE COALESCE(excluded.text, messages.text) END,
             edited = MAX(messages.edited, excluded.edited),
             media_path = COALESCE(excluded.media_path, messages.media_path)`,
        )
        .run({
          id: m.id,
          chatJid,
          senderJid,
          fromMe: m.fromMe ? 1 : 0,
          ts: m.timestamp,
          type: m.type,
          text: m.text,
          mediaPath: m.mediaPath,
          edited: m.edited ? 1 : 0,
          deleted: m.deleted ? 1 : 0,
          status: m.fromMe ? "sent" : "delivered",
        });
      if (!m.edited && !m.deleted) {
        this.db
          .prepare(
            `UPDATE chats SET last_message_at = MAX(COALESCE(last_message_at, 0), ?) WHERE jid = ?`,
          )
          .run(m.timestamp, chatJid);
      }
    });
    tx();
  }

  setStatus(id: string, s: Status): void {
    const row = this.db.prepare("SELECT status FROM messages WHERE id = ?").get(id) as { status: Status } | undefined;
    if (!row) return;
    const cur = row.status;
    const ok = s === "failed" ? cur === "pending" || cur === "sent" : cur === "failed" || RANK[s] > RANK[cur];
    if (ok) this.db.prepare("UPDATE messages SET status = ? WHERE id = ?").run(s, id);
  }

  markViaApi(id: string): void {
    this.db.prepare("UPDATE messages SET via_api = 1 WHERE id = ?").run(id);
  }

  getText(id: string): string | null {
    const r = this.db.prepare("SELECT text FROM messages WHERE id = ?").get(id) as { text: string | null } | undefined;
    return r?.text ?? null;
  }

  getContactName(jid: string): string | null {
    const r = this.db.prepare("SELECT name FROM contacts WHERE jid = ?").get(this.canonical(jid)) as
      | { name: string | null }
      | undefined;
    return r?.name ?? null;
  }

  countSentSince(ts: number): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE via_api = 1 AND ts >= ?").get(ts) as {
      n: number;
    };
    return r.n;
  }

  lastSentAt(): number | null {
    const r = this.db.prepare("SELECT MAX(ts) AS t FROM messages WHERE via_api = 1").get() as { t: number | null };
    return r.t;
  }

  getChat(jid: string): ChatRow | null {
    return toChat(this.db.prepare(`SELECT ${CHAT_COLS} FROM ${CHAT_FROM} WHERE c.jid = ?`).get(this.canonical(jid)) as
      | RawChat
      | undefined);
  }

  listChats(limit: number): ChatRow[] {
    const rows = this.db
      .prepare(`SELECT ${CHAT_COLS} FROM ${CHAT_FROM} ORDER BY c.last_message_at DESC NULLS LAST LIMIT ?`)
      .all(limit) as RawChat[];
    return rows.map((r) => toChat(r)!);
  }

  findChats(query: string): ChatRow[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const phones = phoneVariants(q);
    const phoneClause = phones.map(() => "instr(COALESCE(c.phone, ''), ?) > 0").join(" OR ");
    const rows = this.db
      .prepare(
        `SELECT ${CHAT_COLS} FROM ${CHAT_FROM}
         WHERE instr(lower(COALESCE(c.name, ct.name, '')), ?) > 0 ${phoneClause ? "OR " + phoneClause : ""}
         ORDER BY c.last_message_at DESC NULLS LAST LIMIT 50`,
      )
      .all(q, ...phones) as RawChat[];
    return rows.map((r) => toChat(r)!);
  }

  getMessages(chatJid: string, from?: number, to?: number, limit = 500): MessageRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT ${MSG_COLS} FROM ${MSG_FROM}
           WHERE m.chat_jid = ? AND m.ts >= ? AND m.ts <= ?
           ORDER BY m.ts DESC, m.rowid DESC LIMIT ?
         ) ORDER BY timestamp ASC`,
      )
      .all(this.canonical(chatJid), from ?? 0, to ?? Number.MAX_SAFE_INTEGER, limit) as RawMsg[];
    return rows.map(toMsg);
  }

  search(query: string, opts: { chatJid?: string; from?: number; to?: number; limit?: number }): MessageRow[] {
    const q = query.trim();
    if (!q) return [];
    const filters = ["m.ts >= @from", "m.ts <= @to"];
    if (opts.chatJid) filters.push("m.chat_jid = @chat");
    const params = {
      from: opts.from ?? 0,
      to: opts.to ?? Number.MAX_SAFE_INTEGER,
      chat: opts.chatJid ? this.canonical(opts.chatJid) : null,
      limit: opts.limit ?? 50,
      q: [...q].length >= 3 ? `"${q.replace(/"/g, '""')}"` : `%${q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`,
    };
    const match =
      [...q].length >= 3
        ? "m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH @q)"
        : "lower(m.text) LIKE @q ESCAPE '\\'";
    const rows = this.db
      .prepare(
        `SELECT ${MSG_COLS} FROM ${MSG_FROM} WHERE ${match} AND ${filters.join(" AND ")}
         ORDER BY m.ts DESC LIMIT @limit`,
      )
      .all(params) as RawMsg[];
    return rows.map(toMsg);
  }
}
