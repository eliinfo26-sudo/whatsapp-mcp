import { describe, it, expect } from "vitest";
import { loadConfig, hashPassword, verifyPassword } from "../src/config.js";

const base = { PUBLIC_URL: "https://x.sslip.io", ADMIN_PASSWORD_HASH: "h", SESSION_SECRET: "s" };

describe("loadConfig", () => {
  it("throws on missing PUBLIC_URL", () => {
    expect(() => loadConfig({ ...base, PUBLIC_URL: undefined })).toThrow("missing env: PUBLIC_URL");
  });
  it("throws on missing SESSION_SECRET", () => {
    expect(() => loadConfig({ ...base, SESSION_SECRET: "" })).toThrow("missing env: SESSION_SECRET");
  });
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c).toEqual({ publicUrl: "https://x.sslip.io", port: 3000, dataDir: "/data", adminPasswordHash: "h", sessionSecret: "s" });
  });
  it("reads PORT and DATA_DIR", () => {
    const c = loadConfig({ ...base, PORT: "8080", DATA_DIR: "/tmp/d" });
    expect(c.port).toBe(8080);
    expect(c.dataDir).toBe("/tmp/d");
  });
});

describe("password hashing", () => {
  it("verifies the right password", () => {
    const h = hashPassword("סיסמה-טובה");
    expect(h.startsWith("scrypt:")).toBe(true);
    expect(h).not.toContain("$");
    expect(verifyPassword("סיסמה-טובה", h)).toBe(true);
  });
  it("rejects a wrong password", () => {
    expect(verifyPassword("nope", hashPassword("yes"))).toBe(false);
  });
  it("rejects a malformed hash", () => {
    expect(verifyPassword("x", "garbage")).toBe(false);
  });
});
