import { ApiError, blendedUsd, findModel, type ModelInfo, POLICIES, type Policy } from '@tomato/shared';
import type { Candidate, RequestContext } from '../context.ts';
import { POLICY_MODELS } from '../providers/registry.ts';
import type { Services } from '../services.ts';

const EXPLORE_RATE = 0.05;

/**
 * Which policy applies. `model` can be
 *   a model this gateway knows      tried first, then the default policy's order
 *   a route name of the team        that route's policy
 *   cheapest, fastest, best_quality that policy
 *   anything else, e.g. "auto"      the team's default policy
 */
export function choosePolicy(ctx: RequestContext, s: Services): { policy: Policy; pinned: ModelInfo | null } {
  const { routing, name: team } = ctx.team;
  const asked = ctx.req.model;
  const known = findModel(asked);
  const pinned = known && s.adapters.has(known.provider) ? known : null;
  const builtIn = POLICIES.find((p) => p === asked.replaceAll('-', '_'));
  const named = Object.hasOwn(routing.routes, asked) ? routing.routes[asked] : undefined;
  const policy = pinned ? routing.default : (named ?? builtIn ?? routing.default);
  ctx.route = pinned ? `${pinned.id}/${policy}` : `${named ? asked : team}/${policy}`;
  return { policy, pinned };
}

/** The ordered list of models to try: the best model of each provider first, then the others. */
export function route(ctx: RequestContext, s: Services, choice: { policy: Policy; pinned: ModelInfo | null }): void {
  const span = ctx.tracer.start('route');
  const allowed = POLICY_MODELS.filter(
    (m) => s.credentials.configured(m.provider) && (ctx.team.allowed_providers?.includes(m.provider) ?? true),
  );
  let ordered = rank(allowed, choice.policy, ctx, s);
  if (choice.pinned) {
    if (choice.pinned.provider !== 'mock' && !allowed.includes(choice.pinned)) {
      span.end('error');
      throw new ApiError('invalid_request', `This team may not use ${choice.pinned.id}`, { param: 'model' });
    }
    ordered = [choice.pinned, ...ordered.filter((m) => m !== choice.pinned)];
  }
  const firstOfProvider = ordered.filter((m, i) => ordered.findIndex((o) => o.provider === m.provider) === i);
  ctx.candidates = [...firstOfProvider, ...ordered.filter((m) => !firstOfProvider.includes(m))].map((model): Candidate => ({ model }));
  span.end('ok', { 'tomato.policy': choice.policy, 'tomato.route': ctx.route, 'tomato.candidates': ctx.candidates.map((c) => c.model.id).join(',') });
}

function rank(models: readonly ModelInfo[], policy: Policy, ctx: RequestContext, s: Services): ModelInfo[] {
  const byQuality = (a: ModelInfo, b: ModelInfo) => b.qualityRank - a.qualityRank;
  if (policy === 'best_quality') return [...models].sort(byQuality);
  if (policy === 'cheapest') {
    const card = s.config.card();
    return [...models].sort((a, b) => blendedUsd(a.id, card) - blendedUsd(b.id, card) || byQuality(a, b));
  }
  const mode = ctx.stream ? 'stream' : 'full';
  const measured = (m: ModelInfo) => s.shared.latencyMs(m.id, mode);
  const list = [...models].sort((a, b) => (measured(a) ?? a.defaultTtfbMs) - (measured(b) ?? b.defaultTtfbMs) || byQuality(a, b));
  // Now and then try a model nobody has measured lately, or a faster one would never be noticed.
  const unmeasured = list.findIndex((m, i) => i > 0 && measured(m) === undefined);
  if (unmeasured > 0 && Math.random() < EXPLORE_RATE) list.unshift(...list.splice(unmeasured, 1));
  return list;
}
