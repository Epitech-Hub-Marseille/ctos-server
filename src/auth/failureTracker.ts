const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

/**
 * Locks one username out after repeated failures. Complements the per address rate limit, which a
 * password sprayer on many addresses would avoid. The lock expires by itself so a wrong guess
 * cannot be used to keep a real user out for long.
 */
export class FailureTracker {
  private readonly failures = new Map<string, number[]>();

  isLocked(username: string, now = Date.now()): boolean {
    return this.recent(username, now).length >= MAX_FAILURES;
  }

  recordFailure(username: string, now = Date.now()): void {
    this.failures.set(username.toLowerCase(), [...this.recent(username, now), now]);
  }

  clear(username: string): void {
    this.failures.delete(username.toLowerCase());
  }

  private recent(username: string, now: number): number[] {
    return (this.failures.get(username.toLowerCase()) ?? []).filter((at) => now - at < WINDOW_MS);
  }
}
