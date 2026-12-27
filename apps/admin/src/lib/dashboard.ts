import 'server-only';
import { byModel, byPromptVersion, byTeam, type Metrics, overview, series } from '@tomato/analytics';
import { ch } from './clients.ts';
import { budgetsByTeam, listPrompts } from './data.ts';
import { fillBuckets, type TimeRange } from './ranges.ts';

const EMPTY: Metrics = {
  requests: 0, errors: 0, limited: 0, p50_ms: null, p95_ms: null, overhead_p50_ms: null, overhead_p95_ms: null, cost_mc: 0, eval_cost_mc: 0, tokens_in: 0, tokens_out: 0,
  cache_hits: 0, cache_misses: 0, fallbacks: 0,
};

/** Everything on the dashboard that comes from ClickHouse, for one time range and optionally one team. */
export async function dashboard(range: TimeRange, teamId?: string) {
  const r = { from: range.from, to: range.to, teamId };
  const [totals, points, teamRows, models, promptRows] = await Promise.all([
    overview(ch(), r),
    series(ch(), { ...r, bucketS: range.bucketS }),
    byTeam(ch(), r),
    byModel(ch(), r),
    byPromptVersion(ch(), r),
  ]);
  const [budgets, prompts] = await Promise.all([budgetsByTeam(teamRows.map((t) => t.team_id)), listPrompts()]);
  const promptById = new Map(prompts.map((p) => [p.id, p]));
  return {
    range: { key: range.key, from: range.from.toISOString(), to: range.to.toISOString() },
    totals,
    series: fillBuckets(points, range, EMPTY),
    teams: teamRows.map((t) => ({ ...t, budgets: budgets.get(t.team_id) ?? [] })),
    models,
    prompts: promptRows.map((p) => {
      const prompt = promptById.get(p.prompt_id);
      return { ...p, prompt: prompt?.name ?? p.prompt_id, live: prompt?.live_version === p.prompt_version };
    }),
  };
}
export type Dashboard = Awaited<ReturnType<typeof dashboard>>;
