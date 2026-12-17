# WhatsApp MCP Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A single-user server that holds a WhatsApp linked-device session (Baileys), stores all messages in SQLite, and exposes them to Claude as a remote MCP connector (search, read, send-with-approval), plus a small admin page for status and QR pairing.

**Architecture:** One Node.js process (Docker) on a Hetzner VPS behind Caddy (auto HTTPS on an `sslip.io` hostname). Baileys events → normalizer → SQLite store (FTS5 trigram). Express serves: OAuth (single-user, password) + Streamable-HTTP MCP endpoint + admin page. Sending goes through a guard (existing-chat only, rate limit, daily cap) and a sender (typing presence, then send).

**Tech Stack:** Node 22, TypeScript (ESM), `baileys@7.2.3`, `better-sqlite3@13.2.0`, `@modelcontextprotocol/sdk@1.32.3` (+ its express auth router), `express`, `qrcode`, `pino`, `vitest`, Docker Compose, Caddy 2.

**Spec:** `docs/design.md` (the "עדכון: המטרה העיקרית" section overrides the rest).

## Global Constraints

- Single user. All secrets come from env (`.env` on server, never committed): `ADMIN_PASSWORD_HASH` (scrypt), `SESSION_SECRET`, `PUBLIC_URL`.
- Persistent data only under `/data` (Docker volume): `/data/db.sqlite`, `/data/auth/` (Baileys creds), `/data/media/`.
- Claude has no send path except MCP `send_message`; the tool is annotated `destructiveHint: true`.
- Send guard values: min gap between sends **8 s**; max **40** sends per rolling 24 h; one recipient per call; recipient must be an existing chat in the DB (no messages to numbers never seen).
- Typing presence before send: `clamp(text.length * 40 ms, 1000, 5000)`.
- Reconnect: backoff `min(2^n * 2 s, 5 min)`; on `DisconnectReason.loggedOut` → stop, delete `/data/auth`, state `needs_qr`, never auto-retry.
- Mark-as-read: not on MCP reads (Claude reading must not send blue ticks — reads are not the user opening the chat). *Spec said blue ticks on opening a chat in the web inbox; that inbox is out of v1, so no read receipts are sent.*
- UI/tool text in Hebrew where user-visible (admin page, tool error messages); code identifiers in English.

## Review Focus

1. **WhatsApp logs the device out** → must stop and show `needs_qr`, not loop reconnects (ban risk). Test in Task 4.
2. **Same message delivered twice / edited / status out of order** (history sync re-sends, `messages.update`) → one row, latest text, status never moves backwards. Test in Task 2.
3. **Hebrew search with attached prefixes** ("הכתובת" when searching "כתובת", "וביום") and queries shorter than 3 chars → found / falls back to LIKE. Test in Task 2.
4. **Ambiguous or unknown recipient** (two "דנה", a group and a person with same name, a JID not in DB) → `send_message` refuses with a clear Hebrew error; never guesses. Test in Task 5.
5. **LID vs phone JIDs** (Baileys 7 may deliver `…@lid` for a contact also known as `…@s.whatsapp.net`) → `find_chat` returns one chat with its name and phone, and messages under either JID land in the same chat. Test in Task 3.

---

## File Structure

```
package.json, tsconfig.json, vitest.config.ts, .gitignore, .env.example
src/config.ts            env parsing → Config
src/db/store.ts          SQLite schema + Store class (only module touching SQL)
src/wa/normalize.ts      Baileys WAMessage → NormalizedMessage (pure)
src/wa/jid.ts            JID helpers + LID↔PN alias resolution (pure + store)
src/wa/reconnect.ts      backoff/decision policy (pure)
src/wa/connection.ts     Baileys socket lifecycle; wires events → store; exposes WaClient
src/send/guard.ts        SendGuard: recipient + rate checks
src/send/sender.ts       sendText(): guard → presence → send → store
src/mcp/tools.ts         registerTools(server, deps)
src/auth/oauth.ts        SingleUserOAuthProvider (OAuthServerProvider) + login form
src/web/admin.ts         /admin status + QR page (cookie session)
src/server.ts            express wiring, startup
deploy/Dockerfile, deploy/docker-compose.yml, deploy/Caddyfile, deploy/setup-server.sh, deploy/backup.sh
docs/setup-guide.md      Hebrew step-by-step for the user
tests/*.test.ts          one per module
```

---

### Task 1: Project scaffold + config

**Files:** Create `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` (`node_modules`, `dist`, `.env`, `data/`), `.env.example`, `src/config.ts`. Test: `tests/config.test.ts`.

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv): Config` where `Config = { publicUrl: string; port: number; dataDir: string; adminPasswordHash: string; sessionSecret: string }`. Defaults: `port 3000`, `dataDir "/data"`. Throws `Error("missing env: <NAME>")` for missing `PUBLIC_URL`, `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`.
- Produces: `hashPassword(pw: string): string` / `verifyPassword(pw: string, hash: string): boolean` (scrypt, format `scrypt$<saltHex>$<hashHex>`, timing-safe compare) in `src/config.ts`; script `npm run hash-password -- <pw>` prints a hash.

- [ ] **Step 1:** `git init`; write tests: `loadConfig` throws `missing env: PUBLIC_URL`; defaults applied; `verifyPassword(pw, hashPassword(pw)) === true`, wrong pw → false.
- [ ] **Step 2:** `npx vitest run tests/config.test.ts` → FAIL (module not found).
- [ ] **Step 3:** Implement. `package.json`: `"type":"module"`, scripts `build` (tsc), `start` (node dist/server.js), `test` (vitest run), `hash-password`. Pin deps listed in Tech Stack.
- [ ] **Step 4:** Tests PASS; `npx tsc --noEmit` clean.
- [ ] **Step 5:** Commit `scaffold project and config`.

### Task 2: SQLite store

**Files:** Create `src/db/store.ts`. Test: `tests/store.test.ts` (uses `:memory:`).

**Interfaces:**
- Produces types:
  - `NormalizedMessage = { id: string; chatJid: string; senderJid: string | null; fromMe: boolean; timestamp: number /*unix s*/; type: "text"|"image"|"document"|"audio"|"video"|"sticker"|"location"|"contact"|"other"; text: string | null; mediaPath: string | null; edited?: boolean; deleted?: boolean }`
  - `ChatRow = { jid: string; name: string | null; isGroup: boolean; phone: string | null; lastMessageAt: number | null }`
  - `MessageRow = NormalizedMessage & { senderName: string | null; status: Status }`, `Status = "pending"|"sent"|"delivered"|"read"|"failed"`
- Produces `class Store(path: string)` methods:
  - `upsertChat(c: { jid: string; name?: string | null; isGroup: boolean; phone?: string | null }): void` — never overwrites a non-null name with null.
  - `upsertContact(jid: string, name: string | null): void`
  - `addAlias(aliasJid: string, canonicalJid: string): void`; `canonical(jid: string): string`
  - `saveMessage(m: NormalizedMessage): void` — canonicalizes `chatJid`; idempotent on `id`; on conflict updates text/edited/deleted only; bumps chat `lastMessageAt`.
  - `setStatus(id: string, s: Status): void` — rank `pending<sent<delivered<read`; `failed` only from `pending|sent`; never lowers.
  - `listChats(limit: number): ChatRow[]` ordered by `lastMessageAt desc`.
  - `findChats(query: string): ChatRow[]` — case-insensitive substring on name and phone.
  - `getChat(jid: string): ChatRow | null`
  - `getMessages(chatJid: string, from?: number, to?: number, limit = 500): MessageRow[]` ascending.
  - `search(query: string, opts: { chatJid?: string; from?: number; to?: number; limit?: number }): MessageRow[]` — FTS5 `tokenize='trigram'` when `query.length >= 3`, else `LIKE`; newest first; default limit 50.
  - `countSentSince(ts: number): number`; `lastSentAt(): number | null` (fromMe messages sent via app, flag column `via_api`)
  - `markViaApi(id: string): void`

- [ ] **Step 1: Tests:**
  - `saveMessage` twice same id → one row; second with `text:"x2", edited:true` → text updated, `edited` true.
  - `setStatus("m","read")` then `"delivered"` → stays `read`; `"failed"` after `read` → stays `read`.
  - Search: save "שלחתי לך את הכתובת אתמול" → `search("כתובת")` returns it; `search("וביום")` finds "וביום שני"; `search("כת")` (2 chars) uses LIKE and finds it.
  - `findChats("דנה")` returns both "דנה כהן" and "דנה לוי".
  - Alias: `addAlias("123@lid","972501234567@s.whatsapp.net")`; message saved with chat `123@lid` → `getMessages("972501234567@s.whatsapp.net")` returns it.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with `better-sqlite3`, WAL mode, schema created in constructor (`chats`, `contacts`, `aliases`, `messages`, `messages_fts` external-content with triggers).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `add sqlite store with hebrew search`.

### Task 3: Normalizer + JID helpers

**Files:** Create `src/wa/normalize.ts`, `src/wa/jid.ts`. Test: `tests/normalize.test.ts`.

**Interfaces:**
- Consumes: `NormalizedMessage` (Task 2), Baileys `proto.IWebMessageInfo`.
- Produces: `normalize(msg: proto.IWebMessageInfo): NormalizedMessage | null` — returns null for protocol/reaction/status-broadcast (`status@broadcast`) messages; unwraps `ephemeralMessage`, `viewOnceMessage*`, `documentWithCaptionMessage`, `editedMessage`; edits (`protocolMessage.type === MESSAGE_EDIT`) return the edited target id with `edited: true`; revokes return `{ id: target, deleted: true, text: null }`. Media types set `text` to the caption or null; `mediaPath` null (filled by Task 4).
- Produces: `isGroup(jid: string): boolean`, `phoneOf(jid: string): string | null` (digits for `@s.whatsapp.net`, else null), `aliasPairs(msg): Array<[lid: string, pn: string]>` from `key.remoteJidAlt` / `key.participantAlt` when present.

- [ ] **Step 1: Tests** with fixture objects: plain `conversation`; `extendedTextMessage`; image with caption → `type:"image", text:caption`; `ephemeralMessage` wrapping text; edit protocol msg; revoke; `status@broadcast` → null; reaction → null; group message → `senderJid` = participant; message with `remoteJidAlt` → `aliasPairs` yields the pair.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `add message normalizer`.

### Task 4: Connection lifecycle

**Files:** Create `src/wa/reconnect.ts`, `src/wa/connection.ts`. Test: `tests/reconnect.test.ts`.

**Interfaces:**
- Produces: `decide(statusCode: number | undefined, attempt: number): { action: "reconnect"; delayMs: number } | { action: "needs_qr" }` — `DisconnectReason.loggedOut` (401) and `badSession` (500) → `needs_qr`; else reconnect with `min(2**attempt * 2000, 300000)`.
- Produces: `type ConnState = { state: "connecting"|"open"|"needs_qr"|"qr"; qr: string | null; since: number; me: string | null }`
- Produces: `class WaConnection(store: Store, dataDir: string, logger)` with `start(): Promise<void>`, `getState(): ConnState`, `resetAndPair(): Promise<void>` (wipe auth, start fresh → state `qr`), and `client(): WaClient` where `WaClient = { sendText(jid: string, text: string): Promise<string /*msg id*/>; presence(jid: string, kind: "composing"|"paused"): Promise<void> }`.
- Event wiring (no unit test, verified in Task 8 smoke): `connection.update`, `creds.update`, `messages.upsert` (normalize → download media for image/document/audio/video to `/data/media/<id>.<ext>` via `downloadMediaMessage`, failures logged and message still saved), `messages.update` (edits + status), `message-receipt.update`, `messaging-history.set` (chats, contacts, messages), `contacts.upsert/update`, `groups.upsert/update` (subject → name), alias pairs → `store.addAlias`. `markOnlineOnConnect: false`, `syncFullHistory: true`, browser `Browsers.ubuntu("Chrome")`. Never calls `readMessages`.

- [ ] **Step 1: Tests:** `decide(401,0)` → needs_qr; `decide(428,0)` → reconnect 2000; `decide(428,10)` → 300000; `decide(undefined,1)` → 4000.
- [ ] **Step 2:** FAIL. **Step 3:** Implement both files. **Step 4:** PASS; `tsc --noEmit` clean.
- [ ] **Step 5:** Commit `add whatsapp connection lifecycle`.

### Task 5: Send guard + sender

**Files:** Create `src/send/guard.ts`, `src/send/sender.ts`. Test: `tests/send.test.ts` (fake `WaClient`, fake clock).

**Interfaces:**
- Consumes: `Store`, `WaClient`.
- Produces: `class SendGuard(store: Store, now: () => number)` with `check(jid: string): { ok: true; chat: ChatRow } | { ok: false; error: string }`. Errors (exact Hebrew):
  - unknown jid → `"השיחה לא נמצאה. השתמש ב-find_chat וקבל chat_id מדויק."`
  - gap < 8 s → `"נשלחה הודעה לפני פחות מ-8 שניות. נסה שוב בעוד רגע."`
  - ≥ 40 in 24 h → `"הגעת למכסת 40 הודעות ב-24 שעות."`
- Produces: `sendText(deps: { store: Store; guard: SendGuard; wa: WaClient; sleep: (ms: number) => Promise<void> }, jid: string, text: string): Promise<{ ok: true; id: string } | { ok: false; error: string }>` — empty/whitespace text → error `"ההודעה ריקה."`; text > 4000 chars → `"ההודעה ארוכה מדי."`; presence composing → sleep typing duration → paused → send → `store.saveMessage(fromMe)` + `markViaApi` + `setStatus("sent")`; wa throw → `{ ok:false, error:"השליחה נכשלה: <message>" }`.

- [ ] **Step 1: Tests:** unknown jid refused; second send at +5 s refused, at +9 s allowed; 41st within 24 h refused; sleep called with 1000 for "hi" and 5000 for 500-char text; success persists message with `fromMe` and status `sent`; wa throws → ok false and nothing counted.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `add guarded sender`.

### Task 6: MCP tools

**Files:** Create `src/mcp/tools.ts`. Test: `tests/tools.test.ts` (SDK `McpServer` + `InMemoryTransport` + `Client`).

**Interfaces:**
- Consumes: `Store`, `sendText`, `WaConnection.getState`.
- Produces: `registerTools(server: McpServer, deps: { store: Store; send: (jid: string, text: string) => ReturnType<typeof sendText>; state: () => ConnState }): void` registering (zod schemas, results as text content with JSON, dates rendered as ISO local `Asia/Jerusalem`):
  - `get_status()` → state, me, since.
  - `list_chats({ limit?: number = 30 })`
  - `find_chat({ query: string })` → `[{ chat_id, name, phone, is_group, last_message_at }]`
  - `search_messages({ query: string; chat_id?: string; from?: string /*ISO date*/; to?: string; limit?: number })`
  - `get_messages({ chat_id: string; from?: string; to?: string; limit?: number = 300 })` → each `{ time, sender, from_me, type, text }`
  - `send_message({ chat_id: string; text: string })` — annotations `{ destructiveHint: true, openWorldHint: true }`; description (Hebrew + English) states: "Only after the user explicitly approved this exact text and recipient in the conversation."
  - All read tools: `readOnlyHint: true`.
  - When state ≠ `open`, `send_message` returns error `"וואטסאפ לא מחובר כרגע (מצב: <state>)."`; read tools still work and include a `warning` field.

- [ ] **Step 1: Tests:** list tools → 6 names with correct annotations; `find_chat("דנה")` returns 2; `get_messages` date filter respects range; `send_message` while `needs_qr` → error text; `send_message` happy path calls `send` once.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `add mcp tools`.

### Task 7: OAuth, admin page, server wiring

**Files:** Create `src/auth/oauth.ts`, `src/web/admin.ts`, `src/server.ts`. Test: `tests/server.test.ts` (supertest against `createApp()` with fake connection).

**Interfaces:**
- Produces: `class SingleUserOAuthProvider implements OAuthServerProvider` (clients, codes, tokens stored in SQLite tables via `Store`-owned db handle — add `store.db` getter in Task 2's file if needed). `authorize()` renders a Hebrew password form; POST verifies `verifyPassword`; codes 10 min, access tokens 30 days, refresh tokens 1 year; PKCE enforced by SDK router. Login POST rate-limited: 5 failures / 15 min per IP.
- Produces: `createApp(deps: { config: Config; store: Store; conn: Pick<WaConnection,"getState"|"resetAndPair">; send: ... }): express.Express` mounting `mcpAuthRouter({ provider, issuerUrl: new URL(config.publicUrl) })`, `POST/GET/DELETE /mcp` behind `requireBearerAuth` (Streamable HTTP, stateless: new `McpServer` + transport per request), `/admin` (login with same password, signed `HttpOnly; Secure; SameSite=Lax` cookie, 7 days) showing state, linked number, QR image (via `qrcode.toDataURL`) when state `qr`, button "חבר מחדש (QR)" → `resetAndPair`, auto-refresh every 5 s; `/healthz` → 200 `{state}`.
- `server.ts` main: `loadConfig` → `Store(dataDir/db.sqlite)` → `WaConnection.start()` → `createApp().listen(port)`; `trust proxy` on.

- [ ] **Step 1: Tests:** `GET /mcp` without token → 401 with `WWW-Authenticate`; `/.well-known/oauth-authorization-server` → 200 JSON; full flow (register client → authorize POST correct password → token → `POST /mcp` `tools/list`) returns 6 tools; wrong password → 401 form; 6th wrong attempt → 429; `/admin` without cookie → login page; `/healthz` → 200.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS; full `npm test` green; `npm run build` clean.
- [ ] **Step 5:** Commit `add oauth, admin page and server`.

### Task 8: Deployment + user guide

**Files:** Create `deploy/Dockerfile` (node:22-slim multi-stage, build tools for better-sqlite3, non-root user, `VOLUME /data`), `deploy/docker-compose.yml` (services `app` + `caddy`, volumes `wa-data`, `caddy-data`, `restart: unless-stopped`, app not exposed publicly), `deploy/Caddyfile` (`{$DOMAIN} { reverse_proxy app:3000 }`), `deploy/setup-server.sh` (idempotent: apt update/upgrade, install Docker, ufw allow 22/80/443, disable SSH password auth, unattended-upgrades, create `/opt/wa`), `deploy/backup.sh` (daily cron: `sqlite3 .backup` + tar of `media` and `auth`, keep 7), `docs/setup-guide.md`.

- [ ] **Step 1:** `docker compose -f deploy/docker-compose.yml build` succeeds locally.
- [ ] **Step 2:** Local smoke: run with `PUBLIC_URL=http://localhost:3000` (app only) → `/healthz` 200, `/admin` shows a QR after login (state `qr`). Do not pair a real phone here.
- [ ] **Step 3:** Write `docs/setup-guide.md` in Hebrew, numbered, one action per step, with what the user should see after each:
  1. Create Hetzner account; create server: Ubuntu 24.04, smallest shared-CPU type, location Falkenstein/Nuremberg/Helsinki, add SSH key (guide generates it), name `wa`.
  2. Copy server IP → hostname `wa-<ip-with-dashes>.sslip.io`.
  3. Run `setup-server.sh` (copy/paste command block).
  4. Create `.env` (guide shows how to make the password hash), `docker compose up -d`.
  5. Open `https://<host>/admin`, log in, scan QR from WhatsApp Business → Settings → Linked devices.
  6. claude.ai → Settings → Connectors → Add custom connector → URL `https://<host>/mcp` → log in with password; set `send_message` to "Ask before use / Needs approval".
  7. Test: ask Claude "מה מצב הוואטסאפ?" and "תראה לי את 5 השיחות האחרונות".
  8. Updating: `git pull && docker compose up -d --build`. Re-pairing when banner red.
  9. Risk reminders: open WhatsApp on phone at least weekly; never ask for bulk sends.
- [ ] **Step 4:** Commit `add deployment and setup guide`.
