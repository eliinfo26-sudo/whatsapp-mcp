import { describe, it, expect } from "vitest";
import { decide } from "../src/wa/reconnect.js";

describe("decide", () => {
  it("logged out needs a new QR", () => expect(decide(401, 0)).toEqual({ action: "needs_qr" }));
  it("connection closed backs off from 2s", () => expect(decide(428, 0)).toEqual({ action: "reconnect", delayMs: 2000 }));
  it("backoff caps at 5 minutes", () => expect(decide(428, 10)).toEqual({ action: "reconnect", delayMs: 300000 }));
  it("unknown code reconnects", () => expect(decide(undefined, 1)).toEqual({ action: "reconnect", delayMs: 4000 }));
  it("server error 500 reconnects with backoff", () => expect(decide(500, 2)).toEqual({ action: "reconnect", delayMs: 8000 }));
  it("restart required reconnects immediately", () => expect(decide(515, 3)).toEqual({ action: "reconnect", delayMs: 0 }));
  it("replaced session stops", () => expect(decide(440, 0)).toEqual({ action: "stop", reason: "replaced" }));
  it("forbidden stops", () => expect(decide(403, 0)).toEqual({ action: "stop", reason: "forbidden" }));
});
