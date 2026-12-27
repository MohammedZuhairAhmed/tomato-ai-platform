import { createTeam } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { listTeams } from '@/lib/data.ts';
import { refreshKnown } from '@/lib/providers.ts';
import { createTeamBody } from '@/lib/schemas.ts';

export const GET = route(async ({ req }) => ({ teams: await listTeams(new URL(req.url).searchParams.get('include_hook') === '1') }));

/** Answers with the team's first key, which is shown this once. */
export const POST = route(async ({ req, actor }) => {
  await refreshKnown();
  const b = await readBody(req, createTeamBody);
  const created = await createTeam(
    db(),
    {
      name: b.name,
      routing: b.routing,
      rpm: b.rpm,
      tpm: b.tpm,
      blockedTopics: b.blocked_topics,
      budgets: b.budgets.map((x) => ({ period: x.period, limitInr: x.limit_inr, limitTokens: x.limit_tokens, evalInr: x.eval_inr })),
    },
    actor,
  );
  return { team: created.team, key_id: created.key.key_id, api_key: created.apiKey };
}, 201);
