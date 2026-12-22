export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
};

export class FakeClock implements Clock {
  private currentTime: number;
  private pending: Array<{ at: number; resolve: () => void }> = [];

  constructor(startTime: number = 0) {
    this.currentTime = startTime;
  }

  now(): number {
    return this.currentTime;
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.pending.push({ at: this.currentTime + ms, resolve });
    });
  }

  /**
   * Advance the fake clock by `ms`, resolving any sleeps whose deadline
   * has been reached. Resolutions are flushed before returning.
   */
  async advance(ms: number): Promise<void> {
    const target = this.currentTime + ms;
    while (true) {
      // Find the earliest pending timer that is due by the target time.
      let nextIndex = -1;
      for (let i = 0; i < this.pending.length; i++) {
        const entry = this.pending[i]!;
        if (entry.at <= target && (nextIndex === -1 || entry.at < this.pending[nextIndex]!.at)) {
          nextIndex = i;
        }
      }
      if (nextIndex === -1) {
        break;
      }
      const entry = this.pending.splice(nextIndex, 1)[0]!;
      this.currentTime = Math.max(this.currentTime, entry.at);
      entry.resolve();
      // Allow microtasks scheduled by the resolved promise to run.
      await Promise.resolve();
    }
    this.currentTime = target;
  }

  /**
   * Advance the clock to a specific absolute time.
   */
  async advanceTo(time: number): Promise<void> {
    if (time < this.currentTime) {
      throw new Error(
        `FakeClock cannot move backwards: current=${this.currentTime}, target=${time}`,
      );
    }
    await this.advance(time - this.currentTime);
  }

  /**
   * Number of sleeps currently waiting to be resolved.
   */
  pendingCount(): number {
    return this.pending.length;
  }
}