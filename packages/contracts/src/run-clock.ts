/** Monotonic active time shared by the adapter, account retries and the outer watchdog.
 * Only a trusted local build queue can stop the clock. Even a stuck queue has a deadline. */
export class RunClock {
  private queuedAt: number | null = null;
  private waited = 0;
  private readonly allowance: number;

  constructor(timeoutMs: number, private readonly onQueueChange?: (waiting: boolean) => void) {
    this.allowance = Math.min(timeoutMs, 60 * 60_000);
  }

  enterQueue() {
    if (this.queuedAt !== null) return;
    this.queuedAt = performance.now();
    this.onQueueChange?.(true);
  }

  leaveQueue() {
    if (this.queuedAt === null) return 0;
    const duration = performance.now() - this.queuedAt;
    this.waited += duration;
    this.queuedAt = null;
    this.onQueueChange?.(false);
    return duration;
  }

  private waitedAt(now: number) {
    return this.waited + (this.queuedAt === null ? 0 : now - this.queuedAt);
  }

  get queueMs() {
    return Math.round(this.waitedAt(performance.now()));
  }

  now() {
    const now = performance.now();
    return now - Math.min(this.allowance, this.waitedAt(now));
  }

  /** Recheck at the original deadline, so that queue transitions need no timer churn. */
  after(ms: number, expire: () => void) {
    const deadline = this.now() + ms;
    const check = () => {
      const remaining = deadline - this.now();
      if (remaining <= 0) expire();
      else timer = setTimeout(check, Math.ceil(remaining));
    };
    let timer = setTimeout(check, ms);
    return () => clearTimeout(timer);
  }
}
