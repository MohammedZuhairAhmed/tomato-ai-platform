import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Loads the nearest `.env` above the working directory. Variables that are already set win. */
function loadDotEnv(): void {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const file = join(dir, '.env');
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return;
    }
    if (dir === dirname(dir)) return;
  }
}
loadDotEnv();

/** Small typed readers so that every service fails at start-up with a clear message, not later. */
export function envStr(name: string, fallback?: string): string {
  const v = process.env[name] || fallback;
  if (v === undefined) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return v;
}
export function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  return n;
}
export const envBool = (name: string, fallback = false): boolean => {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : /^(1|true|yes)$/i.test(raw);
};
