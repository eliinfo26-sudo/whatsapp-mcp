import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import pino from "pino";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { loadConfig, type Config } from "./config.js";
import { Store } from "./db/store.js";
import { SingleUserOAuthProvider } from "./auth/oauth.js";
import { adminRouter } from "./web/admin.js";
import { registerTools } from "./mcp/tools.js";
import type { SendResult } from "./send/sender.js";
import { sendText } from "./send/sender.js";
import { SendGuard } from "./send/guard.js";
import { WaConnection, type ConnState } from "./wa/connection.js";

export type AppDeps = {
  config: Config;
  store: Store;
  conn: { getState(): ConnState; resetAndPair(): Promise<void> };
  send: (jid: string, text: string) => Promise<SendResult>;
};

export function createApp(d: AppDeps): express.Express {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  const base = new URL(d.config.publicUrl);
  const mcpUrl = new URL("/mcp", base);
  const provider = new SingleUserOAuthProvider(d.store.db, d.config.adminPasswordHash);

  app.get("/healthz", (_req, res) => {
    res.json({ state: d.conn.getState().state });
  });

  app.use(mcpAuthRouter({ provider, issuerUrl: base, resourceServerUrl: mcpUrl, resourceName: "WhatsApp" }));
  app.post("/oauth/login", express.urlencoded({ extended: false }), (req, res) => void provider.handleLogin(req, res));

  app.use(
    adminRouter({
      passwordHash: d.config.adminPasswordHash,
      sessionSecret: d.config.sessionSecret,
      secureCookie: base.protocol === "https:",
      limiter: provider.limiter,
      conn: d.conn,
    }),
  );

  const auth = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });
  app.post("/mcp", auth, express.json({ limit: "1mb" }), async (req, res) => {
    const server = new McpServer({ name: "whatsapp", version: "0.1.0" });
    registerTools(server, { store: d.store, send: d.send, state: () => d.conn.getState() });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const notAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  };
  app.get("/mcp", auth, notAllowed);
  app.delete("/mcp", auth, notAllowed);

  return app;
}

async function main() {
  const config = loadConfig(process.env);
  const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
  const store = new Store(join(config.dataDir, "db.sqlite"));
  const conn = new WaConnection(store, config.dataDir, logger);
  await conn.start();
  const guard = new SendGuard(store);
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const send = (jid: string, text: string) => sendText({ store, guard, wa: conn.client(), sleep }, jid, text);
  createApp({ config, store, conn, send }).listen(config.port, () => logger.info({ port: config.port }, "listening"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
