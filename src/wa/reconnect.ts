export type Decision =
  | { action: "reconnect"; delayMs: number }
  | { action: "needs_qr" }
  | { action: "stop"; reason: "replaced" | "forbidden" };

const MAX_DELAY_MS = 5 * 60 * 1000;

/** What to do after the socket closed with `statusCode`, on reconnect attempt number `attempt` (0-based). */
export function decide(statusCode: number | undefined, attempt: number): Decision {
  switch (statusCode) {
    case 401:
      return { action: "needs_qr" };
    case 440:
      return { action: "stop", reason: "replaced" };
    case 403:
      return { action: "stop", reason: "forbidden" };
    case 515:
      return { action: "reconnect", delayMs: 0 };
    default:
      return { action: "reconnect", delayMs: Math.min(2 ** attempt * 2000, MAX_DELAY_MS) };
  }
}
