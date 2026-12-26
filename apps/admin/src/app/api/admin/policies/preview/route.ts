import { readBody, route } from '@/lib/api.ts';
import { previewPolicy } from '@/lib/policies.ts';
import { previewPolicyBody } from '@/lib/schemas.ts';

/** Changes nothing, so every role may ask. */
export const POST = route(async ({ req }) => {
  const { definition, team_id } = await readBody(req, previewPolicyBody);
  return { preview: await previewPolicy(definition, team_id) };
});
