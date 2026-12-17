import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import { createHash, randomBytes } from "node:crypto";
import { Store } from "../src/db/store.js";
import { createApp } from "../src/server.js";
import { hashPassword } from "../src/config.js";
import type { ConnState } from "../src/wa/connection.js";

const PW = "סיסמה-נכונה";
const HASH = hashPassword(PW);
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let app: ReturnType<typeof createApp>;
let state: ConnState;
let resets: number;

beforeEach(() => {
  state = { state: "qr", qr: "QRDATA", since: Date.now(), me: null };
  resets = 0;
  app = createApp({
    config: { publicUrl: "http://localhost:3000", port: 3000, dataDir: "/tmp", adminPasswordHash: HASH, sessionSecret: "secret" },
    store: new Store(":memory:"),
    conn: { getState: () => state, resetAndPair: async () => void resets++ },
    send: async () => ({ ok: true, id: "X" }),
  });
});

const b64url = (b: Buffer) => b.toString("base64url");

async function register() {
  const r = await request(app).post("/register").send({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", client_name: "Claude" });
  expect(r.status).toBe(201);
  return r.body.client_id as string;
}

async function authorize(clientId: string, password: string, ip = "1.1.1.1") {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const page = await request(app).get("/authorize").query({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st1",
  });
  expect(page.status).toBe(200);
  expect(page.text).toContain("<form");
  const res = await request(app)
    .post("/oauth/login")
    .set("X-Forwarded-For", ip)
    .type("form")
    .send({ client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, state: "st1", password });
  return { res, verifier };
}

async function token(clientId: string) {
  const { res, verifier } = await authorize(clientId, PW);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.location);
  expect(loc.origin + loc.pathname).toBe(REDIRECT);
  expect(loc.searchParams.get("state")).toBe("st1");
  const t = await request(app).post("/token").type("form").send({
    grant_type: "authorization_code", code: loc.searchParams.get("code"), code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT,
  });
  expect(t.status).toBe(200);
  return t.body as { access_token: string; refresh_token: string };
}

const mcp = (tok?: string) => {
  const r = request(app).post("/mcp").set("Accept", "application/json, text/event-stream").set("Content-Type", "application/json");
  return tok ? r.set("Authorization", `Bearer ${tok}`) : r;
};

describe("oauth + mcp", () => {
  it("rejects /mcp without a token", async () => {
    const r = await mcp().send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toContain("Bearer");
  });
  it("serves authorization server metadata", async () => {
    const r = await request(app).get("/.well-known/oauth-authorization-server");
    expect(r.status).toBe(200);
    expect(r.body.authorization_endpoint).toBe("http://localhost:3000/authorize");
  });
  it("full flow lists six tools", async () => {
    const clientId = await register();
    const { access_token } = await token(clientId);
    const r = await mcp(access_token).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(200);
    expect(r.body.result.tools).toHaveLength(6);
  });
  it("refresh token issues a working access token", async () => {
    const clientId = await register();
    const { refresh_token } = await token(clientId);
    const t = await request(app).post("/token").type("form").send({ grant_type: "refresh_token", refresh_token, client_id: clientId });
    expect(t.status).toBe(200);
    const r = await mcp(t.body.access_token).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(200);
  });
  it("garbage token is rejected", async () => {
    expect((await mcp("nope").send({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });
  it("wrong password re-shows the form with 401", async () => {
    const clientId = await register();
    const { res } = await authorize(clientId, "wrong", "2.2.2.2");
    expect(res.status).toBe(401);
    expect(res.text).toContain("סיסמה שגויה");
  });
  it("redirect uri not registered is refused", async () => {
    const clientId = await register();
    const r = await request(app).post("/oauth/login").type("form")
      .send({ client_id: clientId, redirect_uri: "https://evil.example/cb", code_challenge: "x", state: "s", password: PW });
    expect(r.status).toBe(400);
  });
  it("sixth wrong attempt is rate limited", async () => {
    const clientId = await register();
    for (let i = 0; i < 5; i++) expect((await authorize(clientId, "wrong", "3.3.3.3")).res.status).toBe(401);
    expect((await authorize(clientId, PW, "3.3.3.3")).res.status).toBe(429);
  });
  it("code cannot be used twice", async () => {
    const clientId = await register();
    const { res, verifier } = await authorize(clientId, PW, "4.4.4.4");
    const code = new URL(res.headers.location).searchParams.get("code");
    const body = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT };
    expect((await request(app).post("/token").type("form").send(body)).status).toBe(200);
    expect((await request(app).post("/token").type("form").send(body)).status).toBe(400);
  });
});

describe("admin", () => {
  it("shows a login page without a cookie", async () => {
    const r = await request(app).get("/admin");
    expect(r.status).toBe(200);
    expect(r.text).toContain('type="password"');
    expect(r.text).not.toContain("QRDATA");
  });
  it("logs in and shows the QR", async () => {
    const agent = request.agent(app);
    const l = await agent.post("/admin/login").type("form").send({ password: PW });
    expect(l.status).toBe(302);
    expect(l.headers["set-cookie"][0]).toMatch(/HttpOnly/);
    const r = await agent.get("/admin");
    expect(r.text).toContain("data:image/png;base64");
  });
  it("wrong admin password fails", async () => {
    expect((await request(app).post("/admin/login").type("form").send({ password: "x" })).status).toBe(401);
  });
  it("reset requires login", async () => {
    expect((await request(app).post("/admin/reset")).status).toBe(401);
    expect(resets).toBe(0);
  });
  it("reset works when logged in", async () => {
    const agent = request.agent(app);
    await agent.post("/admin/login").type("form").send({ password: PW });
    expect((await agent.post("/admin/reset")).status).toBe(302);
    expect(resets).toBe(1);
  });
  it("healthz", async () => {
    const r = await request(app).get("/healthz");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ state: "qr" });
  });
});
