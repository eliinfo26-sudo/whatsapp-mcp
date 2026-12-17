import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import makeWASocket, {
  Browsers,
  downloadMediaMessage,
  normalizeMessageContent,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from "baileys";
import type { Logger } from "pino";
import type { NormalizedMessage, Status, Store } from "../db/store.js";
import { bareJid, isGroup, isLid, phoneOf } from "./jid.js";
import { aliasPairs, normalize } from "./normalize.js";
import { decide } from "./reconnect.js";

export type ConnState = {
  state: "connecting" | "open" | "qr" | "needs_qr" | "stopped";
  qr: string | null;
  since: number;
  me: string | null;
  detail?: string;
};

export type WaClient = {
  sendText(jid: string, text: string): Promise<string>;
  presence(jid: string, kind: "composing" | "paused"): Promise<void>;
};

/** proto.WebMessageInfo.Status → our status */
const STATUS: Record<number, Status> = { 0: "failed", 1: "pending", 2: "sent", 3: "delivered", 4: "read", 5: "read" };

const MEDIA_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "audio/ogg; codecs=opus": "ogg",
  "audio/mpeg": "mp3",
  "application/pdf": "pdf",
};

export class WaConnection {
  private sock: WASocket | null = null;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  private st: ConnState = { state: "connecting", qr: null, since: Date.now(), me: null };
  private readonly authDir: string;
  private readonly mediaDir: string;

  constructor(
    private readonly store: Store,
    dataDir: string,
    private readonly logger: Logger,
  ) {
    this.authDir = join(dataDir, "auth");
    this.mediaDir = join(dataDir, "media");
  }

  getState(): ConnState {
    return { ...this.st };
  }

  private set(state: ConnState["state"], extra: Partial<ConnState> = {}) {
    this.st = { ...this.st, state, qr: null, since: Date.now(), detail: undefined, ...extra };
    this.logger.info({ state }, "whatsapp state");
  }

  async start(): Promise<void> {
    await mkdir(this.mediaDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const sock = makeWASocket({
      auth: state,
      logger: this.logger.child({ module: "baileys" }) as never,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: true,
      getMessage: async (key) => {
        const text = key.id ? this.store.getText(key.id) : null;
        return text != null ? { conversation: text } : undefined;
      },
    });
    this.sock = sock;
    this.set("connecting");

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (u) => {
      if (sock !== this.sock) return;
      if (u.qr) this.set("qr", { qr: u.qr });
      if (u.connection === "open") {
        this.attempt = 0;
        this.set("open", { me: sock.user?.id ? bareJid(sock.user.id) : null });
        void this.syncGroupNames(sock);
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        void this.onClose(code);
      }
    });

    sock.ev.on("messages.upsert", ({ messages }) => {
      for (const m of messages) void this.ingest(m);
    });

    sock.ev.on("messaging-history.set", ({ chats, contacts, messages, lidPnMappings }) => {
      for (const map of lidPnMappings ?? []) this.store.addAlias(bareJid(map.lid), bareJid(map.pn));
      for (const c of contacts) this.ingestContact(c);
      for (const c of chats) {
        if (!c.id || c.id === "status@broadcast") continue;
        this.store.upsertChat({ jid: c.id, name: c.name ?? null, isGroup: isGroup(c.id), phone: phoneOf(c.id) });
      }
      for (const m of messages) void this.ingest(m, false);
    });

    sock.ev.on("lid-mapping.update", (map) => this.store.addAlias(bareJid(map.lid), bareJid(map.pn)));
    sock.ev.on("contacts.upsert", (cs) => cs.forEach((c) => this.ingestContact(c)));
    sock.ev.on("contacts.update", (cs) => cs.forEach((c) => c.id && this.ingestContact(c as { id: string })));

    sock.ev.on("groups.upsert", (gs) =>
      gs.forEach((g) => this.store.upsertChat({ jid: g.id, name: g.subject ?? null, isGroup: true })),
    );
    sock.ev.on("groups.update", (gs) =>
      gs.forEach((g) => g.id && g.subject && this.store.upsertChat({ jid: g.id, name: g.subject, isGroup: true })),
    );

    sock.ev.on("messages.update", (updates) => {
      for (const { key, update } of updates) {
        if (!key.id) continue;
        if (typeof update.status === "number" && STATUS[update.status]) this.store.setStatus(key.id, STATUS[update.status]);
        if (update.message) void this.ingest({ key, message: update.message, messageTimestamp: update.messageTimestamp } as WAMessage);
      }
    });

    sock.ev.on("message-receipt.update", (rs) => {
      for (const { key, receipt } of rs) {
        if (!key.id) continue;
        if (receipt.readTimestamp) this.store.setStatus(key.id, "read");
        else if (receipt.receiptTimestamp) this.store.setStatus(key.id, "delivered");
      }
    });
  }

  private ingestContact(c: { id: string; lid?: string; phoneNumber?: string; name?: string; notify?: string }) {
    const lid = c.lid ?? (isLid(c.id) ? c.id : undefined);
    const pn = c.phoneNumber ?? (phoneOf(c.id) ? c.id : undefined);
    if (lid && pn) this.store.addAlias(bareJid(lid), bareJid(pn));
    const name = c.name || c.notify || null;
    if (name) this.store.upsertContact(bareJid(c.id), name);
  }

  private async ingest(m: WAMessage, downloadMedia = true): Promise<void> {
    try {
      for (const [lid, pn] of aliasPairs(m)) this.store.addAlias(lid, pn);
      const n = normalize(m);
      if (!n) return;
      if (n.chatJid && !isGroup(n.chatJid)) {
        this.store.upsertChat({ jid: n.chatJid, isGroup: false, phone: phoneOf(n.chatJid) });
      }
      if (!n.fromMe && n.senderJid && m.pushName && !this.store.getContactName(n.senderJid)) {
        this.store.upsertContact(n.senderJid, m.pushName);
      }
      const withMedia: NormalizedMessage = downloadMedia ? { ...n, mediaPath: await this.saveMedia(m, n) } : n;
      this.store.saveMessage(withMedia);
    } catch (err) {
      this.logger.error({ err, id: m.key?.id }, "failed to ingest message");
    }
  }

  private async saveMedia(m: WAMessage, n: NormalizedMessage): Promise<string | null> {
    if (!["image", "document", "audio", "video"].includes(n.type) || n.edited || n.deleted) return null;
    try {
      const content = normalizeMessageContent(m.message);
      const media =
        content?.imageMessage ?? content?.documentMessage ?? content?.audioMessage ?? content?.videoMessage ?? null;
      const ext = (media?.mimetype && MEDIA_EXT[media.mimetype]) || "bin";
      const buf = await downloadMediaMessage(m, "buffer", {}, {
        logger: this.logger as never,
        reuploadRequest: this.sock!.updateMediaMessage,
      });
      const file = join(this.mediaDir, `${n.id.replace(/[^A-Za-z0-9_-]/g, "_")}.${ext}`);
      await writeFile(file, buf);
      return file;
    } catch (err) {
      this.logger.warn({ err, id: n.id }, "media download failed");
      return null;
    }
  }

  private async syncGroupNames(sock: WASocket) {
    try {
      const groups = await sock.groupFetchAllParticipating();
      for (const g of Object.values(groups)) this.store.upsertChat({ jid: g.id, name: g.subject ?? null, isGroup: true });
    } catch (err) {
      this.logger.warn({ err }, "group sync failed");
    }
  }

  private async onClose(code: number | undefined) {
    const d = decide(code, this.attempt);
    this.logger.warn({ code, decision: d }, "whatsapp connection closed");
    this.sock = null;
    if (d.action === "needs_qr") {
      await rm(this.authDir, { recursive: true, force: true });
      this.set("needs_qr");
      return;
    }
    if (d.action === "stop") {
      this.set("stopped", { detail: d.reason });
      return;
    }
    this.attempt++;
    this.set("connecting");
    this.timer = setTimeout(() => void this.start(), d.delayMs);
  }

  /** Forget the current session and start pairing from scratch (shows a fresh QR). */
  async resetAndPair(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    const old = this.sock;
    this.sock = null;
    old?.end(undefined);
    await rm(this.authDir, { recursive: true, force: true });
    this.attempt = 0;
    await this.start();
  }

  client(): WaClient {
    return {
      sendText: async (jid, text) => {
        if (!this.sock || this.st.state !== "open") throw new Error("whatsapp not connected");
        const sent = await this.sock.sendMessage(jid, { text });
        if (!sent?.key.id) throw new Error("no message id returned");
        return sent.key.id;
      },
      presence: async (jid, kind) => {
        await this.sock?.sendPresenceUpdate(kind, jid);
      },
    };
  }
}
