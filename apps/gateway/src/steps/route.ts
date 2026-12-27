import { ApiError, armOf, blendedUsd, isPolicyId, type ModelInfo, orderModels, POLICIES, type Policy, type PolicyConfig } from '@tomato/shared';
import type { Candidate, OpenSpan, RequestContext } from '../context.ts';
import { catalogueOf, type Services } from '../services.ts';

const EXPLORE_RATE = 0.05;

export interface RouteChoice {
  /** The standard policy, also what is used when the custom one is not known. */
  policy: Policy;
  custom: PolicyConfig | null;
  /** A custom policy the team points to and this gateway does not have. */
  missing: string | null;
  pinned: ModelInfo | null;
  /** The caller's side of an A/B test, or null when this request is not part of one. */
  arm: 0 | 1 | null;
}

/**
 * Which policy applies. `model` can be
 *   a model this gateway knows      tried first, then the default policy's order
 *   a route name of the team        that route's policy
 *   cheapest, fastest, best_quality that policy
 *   anything else, e.g. "auto"      the team's default policy
 * A custom policy can only be chosen in the team's settings. Its name means nothing here.
 */
export function choosePolicy(ctx: RequestContext, s: Services): RouteChoice {
  const { routing, name: team } = ctx.team;
  const asked = ctx.req.model;
  const known = catalogueOf(s).find(asked);
  const pinned = known && s.adapters.has(known.provider) ? known : null;
  const builtIn = POLICIES.find((p) => p === asked.replaceAll('-', '_'));
  const named = Object.hasOwn(routing.routes, asked) ? routing.routes[asked] : undefined;
  const chosen = pinned ? routing.default : (named ?? builtIn ?? routing.default);
  const custom = isPolicyId(chosen) ? (s.config.policy(chosen) ?? null) : null;
  const missing = isPolicyId(chosen) && !custom ? chosen : null;
  const policy = isPolicyId(chosen) ? 'cheapest' : chosen;
  // A new team can arrive a moment before its new policy. That must never fail a request.
  if (missing) ctx.log.warn({ policy: missing }, 'unknown routing policy, using cheapest');
  let arm: 0 | 1 | null = null;
  if (custom) {
    const d = custom.definition;
    // Only a request that both models could serve is a fair comparison. Otherwise all requests with tools
    // could land on one side. An open breaker is no reason to change sides: that would hide a weak model.
    if (d.kind === 'split' && !pinned && d.arms.every((a) => usableModels(ctx, s).some((m) => m.id === a.model))) {
      arm = armOf(d.arms, custom.id, ctx.userTag || (typeof ctx.req.user === 'string' && ctx.req.user) || ctx.traceId);
      ctx.policy = { id: custom.id, version: custom.version, arm: d.arms[arm].model };
    } else ctx.policy = { id: custom.id, version: custom.version, arm: '' };
    ctx.policyRef = `${custom.id}@${custom.revision}${arm === null ? '' : `:${arm}`}`;
  }
  const shown = custom?.name ?? policy;
  ctx.route = pinned ? `${pinned.id}/${shown}` : `${named ? asked : team}/${shown}`;
  return { policy, custom, missing, pinned, arm };
}

/**
 * The ordered list of models to try. A standard policy takes the best model of each provider first, then
 * the others, so that an outage costs one attempt. A custom policy is kept exactly as it was written.
 */
export function route(ctx: RequestContext, s: Services, choice: RouteChoice): void {
  const span = ctx.tracer.start('route');
  const card = s.config.card(ctx.startMs);
  const allowed = usableModels(ctx, s);
  const { custom } = choice;
  // Looked up again: the catalogue can have been replaced since the choice, and its added models are new objects then.
  const pinned = choice.pinned && (catalogueOf(s).find(choice.pinned.id) ?? null);
  if (pinned && pinned.provider !== 'mock' && !allowed.includes(pinned)) {
    span.end('error');
    const missing = reachable(ctx, s, pinned) ? needs(ctx)(pinned) : null;
    const why = missing ? `${pinned.id} cannot answer this request: it does not support ${missing}` : `This team may not use ${pinned.id}`;
    throw new ApiError('invalid_request', why, { param: 'model' });
  }
  const pinnedFirst = (list: ModelInfo[]): ModelInfo[] => (pinned ? [pinned, ...list.filter((m) => m !== pinned)] : list);
  const ms = (m: ModelInfo) => s.shared.latencyMs(m.id, ctx.stream ? 'stream' : 'full');
  let speedIgnored = false;
  let models: ModelInfo[];
  if (custom) {
    const r = orderModels(custom.definition, allowed, { card, latencyMs: ms, arm: choice.arm ?? 0 });
    speedIgnored = r.speed_ignored;
    models = pinnedFirst(r.order.map((o) => o.model));
    if (models.length === 0) throw noModel(span, custom);
  } else {
    const ordered = pinnedFirst(rank(allowed, choice.policy, card, ms));
    const firstOfProvider = ordered.filter((m, i) => ordered.findIndex((o) => o.provider === m.provider) === i);
    models = [...firstOfProvider, ...ordered.filter((m) => !firstOfProvider.includes(m))];
  }
  ctx.candidates = models.map((model): Candidate => ({ model }));
  span.end('ok', {
    'tomato.policy': custom?.name ?? choice.policy, 'tomato.route': ctx.route, 'tomato.candidates': models.map((m) => m.id).join(','),
    ...(custom ? { 'tomato.policy_ref': ctx.policyRef } : {}),
    ...(ctx.policy?.arm ? { 'tomato.arm': ctx.policy.arm } : {}),
    ...(speedIgnored ? { 'tomato.policy_speed_ignored': true } : {}),
    ...(choice.missing ? { 'tomato.policy_unknown': choice.missing } : {}),
  });
}

/** This team may use the model, there is a key for it, and it has a price in the card that will rate this request. Without a price it would be missing from the ledger. */
const reachable = (ctx: RequestContext, s: Services, m: ModelInfo): boolean =>
  s.credentials.configured(m.provider) && s.adapters.has(m.provider) && catalogueOf(s).mayUse(ctx.payer.allowed_providers, m.provider) && s.config.card(ctx.startMs).models[m.id] !== undefined;

/** Every model that could serve this request. */
export function usableModels(ctx: RequestContext, s: Services): ModelInfo[] {
  const missingAbility = needs(ctx);
  return catalogueOf(s).policyModels.filter((m) => reachable(ctx, s, m) && !missingAbility(m));
}

/** What this request needs and a model does not have, in words, or null. */
function needs(ctx: RequestContext): (m: ModelInfo) => string | null {
  const tools = Boolean(ctx.req.tools?.length);
  const schema = ctx.req.response_format?.type === 'json_schema';
  return ({ caps }) => (tools && !caps.tools ? 'tools' : schema && !caps.jsonSchema ? 'a JSON schema' : null);
}

/** Only possible without "others": the policy lists models that this team may not use, or that are off. */
function noModel(span: OpenSpan, p: PolicyConfig): ApiError {
  span.end('error', { 'tomato.policy': p.name });
  return new ApiError('all_providers_unavailable', `The routing policy "${p.name}" has no model that this team can use right now.`);
}

function rank(models: readonly ModelInfo[], policy: Policy, card: ReturnType<Services['config']['card']>, measured: (m: ModelInfo) => number | undefined): ModelInfo[] {
  const byQuality = (a: ModelInfo, b: ModelInfo) => b.qualityRank - a.qualityRank;
  if (policy === 'best_quality') return [...models].sort(byQuality);
  if (policy === 'cheapest') return [...models].sort((a, b) => blendedUsd(a.id, card) - blendedUsd(b.id, card) || byQuality(a, b));
  const list = [...models].sort((a, b) => (measured(a) ?? a.defaultTtfbMs) - (measured(b) ?? b.defaultTtfbMs) || byQuality(a, b));
  // Now and then try a model nobody has measured lately, or a faster one would never be noticed.
  const unmeasured = list.findIndex((m, i) => i > 0 && measured(m) === undefined);
  if (unmeasured > 0 && Math.random() < EXPLORE_RATE) list.unshift(...list.splice(unmeasured, 1));
  return list;
}
