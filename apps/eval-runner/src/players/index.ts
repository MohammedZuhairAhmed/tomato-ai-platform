/** The kinds of packs. The one for our own demo agent is the only code here that knows a team's business. */
import { RunError } from '../gateway-client.ts';
import { genericPlayer } from './generic.ts';
import { supportAgentPlayer } from './support-agent/index.ts';
import type { CasePlayer } from './types.ts';

const players: CasePlayer[] = [genericPlayer, supportAgentPlayer];

export function playerFor(kind: string): CasePlayer {
  const player = players.find((p) => p.kind === kind);
  if (!player) throw new RunError(`there is no player for eval packs of the kind "${kind}"`);
  return player;
}
