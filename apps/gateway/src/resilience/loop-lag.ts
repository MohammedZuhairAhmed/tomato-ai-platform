import { type IntervalHistogram, monitorEventLoopDelay } from 'node:perf_hooks';

const RESOLUTION_MS = 10;

/**
 * Knows when this process has more work than its one core can do. A request takes many turns of the event
 * loop, so a wait of 50 ms per turn already means a second or more for the caller, and for everyone else's
 * streams too. Counting requests does not show this: 600 may be easy, or far too many with long prompts.
 */
export class LoopLag {
  private readonly delay: IntervalHistogram;
  private readonly timer: NodeJS.Timeout;
  /** The usual wait per turn over the last moments. The median, so that one pause of the garbage collector does not count. */
  ms = 0;

  constructor(
    private readonly maxMs: number,
    onReading: (ms: number) => void = () => {},
    windowMs = 250,
  ) {
    this.delay = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
    this.delay.enable();
    this.timer = setInterval(() => {
      this.ms = Math.max(0, this.delay.percentile(50) / 1e6 - RESOLUTION_MS);
      this.delay.reset();
      onReading(this.ms);
    }, windowMs);
    this.timer.unref();
  }
  get tooHigh(): boolean {
    return this.maxMs > 0 && this.ms > this.maxMs;
  }
  close(): void {
    clearInterval(this.timer);
    this.delay.disable();
  }
}
