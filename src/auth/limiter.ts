const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

/** Counts failed password attempts per IP in a sliding 15-minute window. */
export class LoginLimiter {
  private failures = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  private recent(ip: string): number[] {
    const list = (this.failures.get(ip) ?? []).filter((t) => this.now() - t < WINDOW_MS);
    this.failures.set(ip, list);
    return list;
  }

  blocked(ip: string): boolean {
    return this.recent(ip).length >= MAX_FAILURES;
  }

  fail(ip: string): void {
    this.recent(ip).push(this.now());
  }

  reset(ip: string): void {
    this.failures.delete(ip);
  }
}
