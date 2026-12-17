import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type Database from "better-sqlite3";
import { verifyPassword } from "../config.js";
import { LoginLimiter } from "./limiter.js";
import { escapeHtml, page } from "../web/html.js";

const CODE_TTL_S = 10 * 60;
const ACCESS_TTL_S = 30 * 24 * 3600;
const REFRESH_TTL_S = 365 * 24 * 3600;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY, client_id TEXT NOT NULL, challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, expires INTEGER NOT NULL
);
`;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const nowS = () => Math.floor(Date.now() / 1000);

function loginForm(fields: Record<string, string>, error?: string): string {
  const hidden = Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("");
  return page(
    "חיבור Claude לוואטסאפ",
    `<h1>חיבור Claude לוואטסאפ</h1>
     <p>הזן את הסיסמה כדי לאשר ל-Claude גישה לוואטסאפ שלך.</p>
     ${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
     <form method="post" action="/oauth/login">${hidden}
       <input type="password" name="password" autofocus required placeholder="סיסמה">
       <button type="submit">אישור</button>
     </form>`,
  );
}

export class SingleUserOAuthProvider implements OAuthServerProvider {
  readonly limiter = new LoginLimiter();

  constructor(
    private readonly db: Database.Database,
    private readonly passwordHash: string,
  ) {
    db.exec(SCHEMA);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => {
        const r = this.db.prepare("SELECT data FROM oauth_clients WHERE client_id = ?").get(id) as
          | { data: string }
          | undefined;
        return r ? (JSON.parse(r.data) as OAuthClientInformationFull) : undefined;
      },
      registerClient: (c) => {
        const full: OAuthClientInformationFull = { ...c, client_id: randomUUID(), client_id_issued_at: nowS() };
        this.db.prepare("INSERT INTO oauth_clients (client_id, data) VALUES (?, ?)").run(full.client_id, JSON.stringify(full));
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    res.status(200).type("html").send(
      loginForm({
        client_id: client.client_id,
        redirect_uri: params.redirectUri,
        code_challenge: params.codeChallenge,
        state: params.state ?? "",
      }),
    );
  }

  /** POST /oauth/login: the password form submitted from authorize(). */
  async handleLogin(req: Request, res: Response): Promise<void> {
    const b = (req.body ?? {}) as Record<string, string>;
    const fields = {
      client_id: b.client_id ?? "",
      redirect_uri: b.redirect_uri ?? "",
      code_challenge: b.code_challenge ?? "",
      state: b.state ?? "",
    };
    const client = await this.clientsStore.getClient(fields.client_id);
    if (!client || !client.redirect_uris.map(String).includes(fields.redirect_uri) || !fields.code_challenge) {
      res.status(400).type("text").send("invalid authorization request");
      return;
    }
    const ip = req.ip ?? "unknown";
    if (this.limiter.blocked(ip)) {
      res.status(429).type("html").send(loginForm(fields, "יותר מדי ניסיונות. נסה שוב בעוד 15 דקות."));
      return;
    }
    if (!verifyPassword(b.password ?? "", this.passwordHash)) {
      this.limiter.fail(ip);
      res.status(401).type("html").send(loginForm(fields, "סיסמה שגויה."));
      return;
    }
    this.limiter.reset(ip);
    const code = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO oauth_codes (code, client_id, challenge, redirect_uri, expires) VALUES (?, ?, ?, ?, ?)")
      .run(code, client.client_id, fields.code_challenge, fields.redirect_uri, nowS() + CODE_TTL_S);
    const target = new URL(fields.redirect_uri);
    target.searchParams.set("code", code);
    if (fields.state) target.searchParams.set("state", fields.state);
    res.redirect(302, target.toString());
  }

  private code(client: OAuthClientInformationFull, code: string) {
    const r = this.db.prepare("SELECT * FROM oauth_codes WHERE code = ?").get(code) as
      | { client_id: string; challenge: string; redirect_uri: string; expires: number }
      | undefined;
    if (!r || r.client_id !== client.client_id || r.expires < nowS()) throw new InvalidGrantError("invalid code");
    return r;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.code(client, code).challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const r = this.code(client, code);
    if (redirectUri && redirectUri !== r.redirect_uri) throw new InvalidGrantError("redirect_uri mismatch");
    this.db.prepare("DELETE FROM oauth_codes WHERE code = ?").run(code);
    return this.issue(client.client_id);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const h = sha(refreshToken);
    const r = this.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(h) as
      | { client_id: string; expires: number }
      | undefined;
    if (!r || r.client_id !== client.client_id || r.expires < nowS()) throw new InvalidGrantError("invalid refresh token");
    this.db.prepare("DELETE FROM oauth_tokens WHERE token_hash = ?").run(h);
    return this.issue(client.client_id);
  }

  private issue(clientId: string): OAuthTokens {
    const access = randomBytes(32).toString("base64url");
    const refresh = randomBytes(32).toString("base64url");
    const ins = this.db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, expires) VALUES (?, ?, ?, ?)");
    ins.run(sha(access), "access", clientId, nowS() + ACCESS_TTL_S);
    ins.run(sha(refresh), "refresh", clientId, nowS() + REFRESH_TTL_S);
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires < ?").run(nowS());
    return { access_token: access, token_type: "bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const r = this.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'").get(sha(token)) as
      | { client_id: string; expires: number }
      | undefined;
    if (!r || r.expires < nowS()) throw new InvalidTokenError("invalid token");
    return { token, clientId: r.client_id, scopes: [], expiresAt: r.expires };
  }
}
