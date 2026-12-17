import { createHmac, timingSafeEqual } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import QRCode from "qrcode";
import { verifyPassword } from "../config.js";
import type { LoginLimiter } from "../auth/limiter.js";
import type { ConnState } from "../wa/connection.js";
import { escapeHtml, page } from "./html.js";

const COOKIE = "wa_admin";
const TTL_MS = 7 * 24 * 3600 * 1000;

export type AdminDeps = {
  passwordHash: string;
  sessionSecret: string;
  secureCookie: boolean;
  limiter: LoginLimiter;
  conn: { getState(): ConnState; resetAndPair(): Promise<void> };
};

const STATE_TEXT: Record<ConnState["state"], string> = {
  open: "מחובר ✅",
  connecting: "מתחבר…",
  qr: "ממתין לסריקת QR",
  needs_qr: "וואטסאפ ניתק את המכשיר. צריך לסרוק QR מחדש.",
  stopped: "החיבור נעצר.",
};

export function adminRouter(d: AdminDeps): Router {
  const r = express.Router();
  const sign = (exp: number) => createHmac("sha256", d.sessionSecret).update(String(exp)).digest("hex");

  const loggedIn = (req: Request) => {
    const raw = (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1);
    if (!raw) return false;
    const [exp, mac] = raw.split(".");
    if (!exp || !mac || Number(exp) < Date.now()) return false;
    const want = Buffer.from(sign(Number(exp)));
    const got = Buffer.from(mac);
    return want.length === got.length && timingSafeEqual(want, got);
  };

  const loginPage = (error?: string) =>
    page(
      "ניהול וואטסאפ",
      `<h1>ניהול חיבור הוואטסאפ</h1>${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
       <form method="post" action="/admin/login"><input type="password" name="password" autofocus required placeholder="סיסמה">
       <button type="submit">כניסה</button></form>`,
    );

  r.get("/admin", async (req: Request, res: Response) => {
    if (!loggedIn(req)) {
      res.type("html").send(loginPage());
      return;
    }
    const s = d.conn.getState();
    const qr = s.state === "qr" && s.qr ? await QRCode.toDataURL(s.qr, { margin: 1, width: 300 }) : null;
    const bad = s.state === "needs_qr" || s.state === "stopped";
    res.type("html").send(
      page(
        "ניהול וואטסאפ",
        `<h1>חיבור הוואטסאפ</h1>
         <p class="${bad ? "bad" : "ok"}">${escapeHtml(STATE_TEXT[s.state])}${s.detail ? ` (${escapeHtml(s.detail)})` : ""}</p>
         ${s.me ? `<dl><dt>מספר מחובר</dt><dd dir="ltr">${escapeHtml(s.me.split("@")[0])}</dd></dl>` : ""}
         ${qr ? `<p>בטלפון: וואטסאפ ← הגדרות ← מכשירים מקושרים ← קישור מכשיר, וסרוק:</p><img alt="QR" src="${qr}">` : ""}
         ${s.state !== "qr" ? `<form method="post" action="/admin/reset" onsubmit="return confirm('לנתק ולחבר מחדש עם QR?')"><button type="submit">חבר מחדש (QR)</button></form>` : ""}`,
        '<meta http-equiv="refresh" content="5">',
      ),
    );
  });

  r.post("/admin/login", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
    const ip = req.ip ?? "unknown";
    if (d.limiter.blocked(ip)) {
      res.status(429).type("html").send(loginPage("יותר מדי ניסיונות. נסה שוב בעוד 15 דקות."));
      return;
    }
    if (!verifyPassword(String(req.body?.password ?? ""), d.passwordHash)) {
      d.limiter.fail(ip);
      res.status(401).type("html").send(loginPage("סיסמה שגויה."));
      return;
    }
    d.limiter.reset(ip);
    const exp = Date.now() + TTL_MS;
    res.cookie(COOKIE, `${exp}.${sign(exp)}`, {
      httpOnly: true,
      secure: d.secureCookie,
      sameSite: "lax",
      maxAge: TTL_MS,
      path: "/admin",
    });
    res.redirect(302, "/admin");
  });

  r.post("/admin/reset", async (req: Request, res: Response) => {
    if (!loggedIn(req)) {
      res.status(401).send("unauthorized");
      return;
    }
    await d.conn.resetAndPair();
    res.redirect(302, "/admin");
  });

  return r;
}
