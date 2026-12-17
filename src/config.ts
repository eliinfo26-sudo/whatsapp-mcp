import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export type Config = {
  publicUrl: string;
  port: number;
  dataDir: string;
  adminPasswordHash: string;
  sessionSecret: string;
};

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing env: ${name}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return {
    publicUrl: required(env, "PUBLIC_URL").replace(/\/+$/, ""),
    port: env.PORT ? Number(env.PORT) : 3000,
    dataDir: env.DATA_DIR || "/data",
    adminPasswordHash: required(env, "ADMIN_PASSWORD_HASH"),
    sessionSecret: required(env, "SESSION_SECRET"),
  };
}

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const expected = Buffer.from(parts[2], "hex");
  if (expected.length !== 32) return false;
  const actual = scryptSync(pw, Buffer.from(parts[1], "hex"), 32);
  return timingSafeEqual(actual, expected);
}
