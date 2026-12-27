import { envBool, envStr, isAllowedProvider, type ProviderConfig, type ProviderName } from '@tomato/shared';
import { checkUrl } from '@tomato/shared/address';
import type { Agent } from 'undici';
import { log } from '../logger.ts';
import { settings } from '../settings.ts';
import { AnthropicAdapter } from './anthropic.ts';
import { createPool, keepKeysOut } from './http.ts';
import { MockAdapter } from './mock.ts';
import { OpenAiAdapter } from './openai.ts';
import { OpenAiCompatibleAdapter } from './openai-compatible.ts';
import type { ProviderAdapter } from './types.ts';

/**
 * One adapter per provider: the built-in ones from the start, the added ones as the configuration has
 * them. A provider that is switched off keeps its adapter, because its check needs one.
 */
export class Adapters {
  readonly all = new Map<ProviderName, ProviderAdapter>();
  private readonly added = new Map<string, { made: string; pool: Agent }>();

  constructor() {
    this.all.set('openai', keepKeysOut(new OpenAiAdapter(createPool(settings.limits.perProvider))));
    this.all.set('anthropic', keepKeysOut(new AnthropicAdapter(createPool(settings.limits.perProvider))));
    if (settings.mockProvider) this.all.set('mock', new MockAdapter());
  }

  /** Makes what is new, replaces what has another address or other settings, and leaves the rest alone. */
  sync(providers: readonly ProviderConfig[]): void {
    const wanted = new Map(providers.filter((p) => p.kind === 'openai_compatible' && !p.deleted && isAllowedProvider(p) && !this.isBuiltIn(p.id)).map((p) => [p.id, p]));
    for (const id of this.added.keys()) if (!wanted.has(id)) this.drop(id);
    for (const p of wanted.values()) {
      const made = JSON.stringify([p.base_url, p.name, p.settings]);
      if (this.added.get(p.id)?.made === made) continue;
      const url = addressOf(p);
      const old = this.added.get(p.id);
      if (!url) {
        this.drop(p.id);
        continue;
      }
      const pool = createPool(settings.limits.perProvider, !envBool('USE_STANDIN'));
      this.all.set(p.id, keepKeysOut(new OpenAiCompatibleAdapter(p, url, pool)));
      this.added.set(p.id, { made, pool });
      retire(old?.pool);
    }
  }

  private isBuiltIn = (id: string): boolean => this.all.has(id) && !this.added.has(id);
  private drop(id: string): void {
    const old = this.added.get(id);
    if (!old) return;
    this.added.delete(id);
    this.all.delete(id);
    retire(old.pool);
  }
}

/** Takes no new calls, and closes its connections once the open ones have ended. */
const retire = (pool: Agent | undefined): void => void pool?.close().catch(() => {});

/** With the stand-in every provider is played by it, so the local setup and the demo never call out. */
function addressOf(p: ProviderConfig): string | null {
  try {
    checkUrl(p.base_url ?? '');
  } catch (e) {
    log.error({ provider: p.id, reason: (e as Error).message }, 'the address of this provider is not allowed, so it is not used');
    return null;
  }
  return envBool('USE_STANDIN') ? `${envStr('STANDIN_URL', 'http://127.0.0.1:9100')}/compat/${p.id}/v1` : p.base_url;
}
