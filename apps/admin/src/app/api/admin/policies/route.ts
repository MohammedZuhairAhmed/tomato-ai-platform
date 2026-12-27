import { createPolicy } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { listPolicies } from '@/lib/policies.ts';
import { createPolicyBody } from '@/lib/schemas.ts';

export const GET = route(async () => ({ policies: await listPolicies() }));

export const POST = route(async ({ req, actor }) => ({ policy: await createPolicy(db(), await readBody(req, createPolicyBody), actor) }), 201);
