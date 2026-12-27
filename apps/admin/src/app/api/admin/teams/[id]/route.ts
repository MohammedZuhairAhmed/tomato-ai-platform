import { deleteTeam, type TeamPatch, updateTeam } from '@tomato/db';
import { ApiError } from '@tomato/shared';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { getTeam } from '@/lib/data.ts';
import { refreshKnown } from '@/lib/providers.ts';
import { patchTeamBody, reasonBody } from '@/lib/schemas.ts';

type P = { id: string };

export const GET = route<P>(async ({ params }) => {
  const team = await getTeam(params.id);
  if (!team) throw new ApiError('not_found', `No team with id ${params.id}`);
  return team;
});

export const PATCH = route<P>(async ({ req, params, actor }) => {
  await refreshKnown();
  const b = await readBody(req, patchTeamBody);
  const patch: TeamPatch = {
    name: b.name,
    routing: b.routing,
    rpm: b.rpm,
    tpm: b.tpm,
    maxOutputTokens: b.max_output_tokens,
    blockedTopics: b.blocked_topics,
    registryOnly: b.registry_only,
    piiRehydrate: b.pii_rehydrate,
    payloadLogging: b.payload_logging,
    allowedProviders: b.allowed_providers,
    outputSchema: b.output_schema,
    cacheEnabled: b.cache?.enabled,
    cacheTtlS: b.cache?.ttl_s,
    cacheThreshold: b.cache?.threshold,
    pii: b.pii,
  };
  // Only the fields that were sent, so the audit row lists what changed and nothing else.
  const sent = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  return { team: await updateTeam(db(), params.id, sent, actor, b.reason) };
});

export const DELETE = route<P>(async ({ req, params, actor }) => {
  await deleteTeam(db(), params.id, actor, (await readBody(req, reasonBody)).reason);
});
