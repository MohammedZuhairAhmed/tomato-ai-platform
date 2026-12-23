import { ApiError, type ChatMessage, parsePromptRef, renderTemplate } from '@tomato/shared';
import type { RequestContext } from '../context.ts';
import type { Services } from '../services.ts';

const isSystem = (m: ChatMessage): boolean => m.role === 'system' || m.role === 'developer';

/** Turns `prompt_id` and `variables` into a system message placed before everything else. */
export async function resolvePrompt(ctx: RequestContext, s: Services): Promise<void> {
  const { req, team } = ctx;
  if (team.registry_only && req.messages.some(isSystem)) {
    throw new ApiError('system_message_not_allowed', 'This team only allows system prompts from the registry. Use "prompt_id".', { param: 'messages' });
  }
  if (!req.prompt_id) return;

  const span = ctx.tracer.start('prompt.resolve', { 'tomato.prompt_ref': req.prompt_id });
  try {
    const ref = parsePromptRef(req.prompt_id);
    const prompt = await s.config.prompt(ref.name);
    const live = prompt.live;
    const revoked = ref.version === null ? undefined : prompt.revoked.find((r) => r.version === ref.version);
    if (revoked?.mode === 'block') {
      throw new ApiError(
        'prompt_version_revoked',
        `Version ${revoked.version} of "${prompt.name}" was revoked. ${live ? `Start again on version ${live.version}.` : 'No version is live.'}`,
        { param: 'prompt_id', extra: { live_version: live?.version ?? null } },
      );
    }
    const redirected = revoked?.mode === 'redirect';
    const version = ref.version === null || redirected || ref.version === live?.version ? live : await s.config.promptVersion(prompt, ref.version);
    if (!version) throw new ApiError('prompt_not_found', `Prompt "${prompt.name}" has no live version yet`, { param: 'prompt_id' });

    let variables = req.variables ?? {};
    // A redirected caller sends the old version's variables: extra ones are dropped, missing ones still fail.
    if (redirected) variables = Object.fromEntries(Object.entries(variables).filter(([k]) => version.variables.includes(k)));
    const messages: ChatMessage[] = [{ role: 'system', content: renderTemplate(version.template, variables) }, ...req.messages];
    if (redirected && revoked.migration_note) {
      const lastUser = messages.findLastIndex((m) => m.role === 'user');
      messages.splice(lastUser === -1 ? messages.length : lastUser, 0, { role: 'system', content: revoked.migration_note });
    }
    ctx.req = { ...req, messages };
    ctx.prompt = { id: prompt.prompt_id, version: version.version, redirected };
    span.end('ok', { 'tomato.prompt_id': prompt.prompt_id, 'tomato.prompt_version': version.version, 'tomato.prompt_redirected': redirected });
  } finally {
    span.end('error');
  }
}
