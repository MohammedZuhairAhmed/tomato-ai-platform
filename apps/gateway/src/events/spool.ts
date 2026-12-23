import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageEvent } from '@tomato/shared';

/**
 * Append-only file for usage events that Kafka did not accept. Nothing that costs money is dropped:
 * events wait here, survive a restart, and are sent when Kafka is back. Sending one twice is
 * harmless because the ledger ignores an event id it already has.
 */
export class UsageSpool {
  private readonly current: string;
  depth = 0;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string) {
    this.current = join(dir, 'usage.ndjson');
  }

  async open(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const f of await this.files()) this.depth += (await this.read(f)).length;
  }

  /** Writes are queued one after the other, so lines never mix. */
  append(event: UsageEvent): Promise<void> {
    this.depth++;
    this.writing = this.writing.catch(() => {}).then(() => appendFile(this.current, `${JSON.stringify(event)}\n`));
    return this.writing;
  }

  private files = async (): Promise<string[]> => (await readdir(this.dir)).filter((f) => f.endsWith('.ndjson')).map((f) => join(this.dir, f));

  /** A crash can leave half a line at the end of the file. It is skipped, not fatal. */
  private async read(file: string): Promise<UsageEvent[]> {
    return (await readFile(file, 'utf8')).split('\n').flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as UsageEvent] : [];
      } catch {
        return [];
      }
    });
  }

  /** Sends everything. What could not be sent stays on disk. */
  async drain(send: (e: UsageEvent) => Promise<void>): Promise<number> {
    if (this.depth === 0) return 0;
    await this.writing.catch(() => {});
    // One event goes first. If it fails, Kafka is still down and nothing else is touched.
    const [oldest] = (await this.files()).sort();
    const [probe] = oldest ? await this.read(oldest) : [];
    if (!probe || !(await send(probe).then(() => true, () => false))) return 0;
    // New events go to a new file while the old ones are being sent.
    await rename(this.current, join(this.dir, `replay-${Date.now()}.ndjson`)).catch(() => {});
    let sent = 0;
    for (const file of await this.files()) {
      if (file === this.current) continue;
      const events = await this.read(file);
      const failed: UsageEvent[] = [];
      for (let i = 0; i < events.length; i += 200) {
        const batch = events.slice(i, i + 200);
        const results = await Promise.allSettled(batch.map(send));
        results.forEach((r, j) => r.status === 'rejected' && failed.push(batch[j] as UsageEvent));
      }
      if (failed.length) await writeFile(file, failed.map((e) => `${JSON.stringify(e)}\n`).join(''));
      else await rm(file);
      sent += events.length - failed.length;
      this.depth = Math.max(0, this.depth - (events.length - failed.length));
    }
    return sent;
  }
}
