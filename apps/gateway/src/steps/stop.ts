/**
 * Stop sequences for models that do not support them. The text is cut here, and a sequence that is
 * split over two chunks is still found, because a possible beginning of one is held back.
 */
export class StopCutter {
  private held = '';
  stopped = false;
  private readonly longest: number;

  constructor(private readonly stops: readonly string[]) {
    this.longest = Math.max(0, ...stops.map((s) => s.length));
  }

  static for(stop: string | string[] | null | undefined, supported: boolean): StopCutter {
    return new StopCutter(supported ? [] : [stop ?? []].flat().filter(Boolean));
  }

  push(text: string): string {
    if (this.longest === 0) return text;
    if (this.stopped) return '';
    const buf = this.held + text;
    const found = this.stops.map((s) => buf.indexOf(s)).filter((i) => i !== -1);
    if (found.length) {
      this.stopped = true;
      this.held = '';
      return buf.slice(0, Math.min(...found));
    }
    // Hold back only a tail that could still grow into a stop sequence.
    let keep = 0;
    for (let n = Math.min(this.longest - 1, buf.length); n > 0 && !keep; n--) {
      if (this.stops.some((s) => s.startsWith(buf.slice(-n)))) keep = n;
    }
    this.held = keep ? buf.slice(-keep) : '';
    return keep ? buf.slice(0, -keep) : buf;
  }

  flush(): string {
    const rest = this.held;
    this.held = '';
    return rest;
  }
}
