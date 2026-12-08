// Keeps the signer going when its own database or the item store cannot be reached: it stops
// ticking, so nothing is placed, alerts once, and opens a fresh signer from the databases with
// a growing pause until that works, then alerts once more. A fresh signer is the same as the
// restart crash-only relied on (receipts left in the outbox are delivered, holds start again),
// but the process, and so the bot and its collapsed alerts, stays.
import type { Alerts } from "./ports.ts";

export interface Ticking {
  tick(): Promise<void>;
}

export interface RunnerOptions {
  /** A signer (with key intake) started from its databases; throws if they cannot be reached. */
  open: () => Promise<Ticking>;
  alerts: Alerts;
  sleep: (ms: number) => Promise<void>;
  firstDelayMs?: number;
  maxDelayMs?: number;
}

export class Runner {
  private current: Ticking | null = null;
  private failing = false;
  private readonly opts: Required<RunnerOptions>;

  constructor(opts: RunnerOptions) {
    this.opts = { firstDelayMs: 2000, maxDelayMs: 60_000, ...opts };
  }

  /** One tick, or, after a failure, waiting until a fresh signer opens. Never throws. */
  async run(): Promise<void> {
    if (this.current === null) await this.reopen();
    try {
      await this.current?.tick();
    } catch (error) {
      this.down(error);
      this.current = null;
      await this.reopen();
    }
  }

  private async reopen(): Promise<void> {
    let delay = this.opts.firstDelayMs;
    for (;;) {
      if (this.failing) await this.opts.sleep(delay);
      try {
        this.current = await this.opts.open();
      } catch (error) {
        this.down(error);
        delay = Math.min(delay * 2, this.opts.maxDelayMs);
        continue;
      }
      if (this.failing) {
        this.failing = false;
        this.opts.alerts.alert("signer resumed: its database and the item store answer again");
      }
      return;
    }
  }

  private down(error: unknown): void {
    if (this.failing) return;
    this.failing = true;
    const why = error instanceof Error ? error.message : String(error);
    this.opts.alerts.alert(`signer paused, placing nothing until it can reach its data: ${why}`);
  }
}
