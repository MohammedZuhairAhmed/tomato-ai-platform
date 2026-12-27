import type { Metadata } from 'next';
import Link from 'next/link';
import { CreatePrompt } from '@/components/prompt-forms.tsx';
import { Badge, Card, Empty } from '@/components/ui.tsx';
import { Guard, LastRun } from '@/components/last-run.tsx';
import { QuerySelect } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { listPrompts, listTeams } from '@/lib/data.ts';
import { guardOf } from '@/lib/packs.ts';

export const metadata: Metadata = { title: 'Prompts' };

export default async function PromptsPage({ searchParams }: { searchParams: Promise<{ team?: string }> }) {
  const { role } = await requireUser();
  const { team = '' } = await searchParams;
  const [prompts, teams] = await Promise.all([listPrompts(team || undefined), listTeams()]);
  const guards = await guardOf(prompts.map((p) => p.id));
  const teamOptions = teams.map((t) => ({ value: t.id, label: t.name }));
  return (
    <>
      <div className="head">
        <h1>Prompts</h1>
        <div className="row">
          <QuerySelect name="team" label="Team" value={team} options={[{ value: '', label: 'All teams' }, ...teamOptions]} />
          <CreatePrompt disabled={role === 'viewer'} teams={teamOptions} />
        </div>
      </div>
      <Card title={`${prompts.length} prompts`} flush>
        {prompts.length === 0 ? (
          <Empty>No prompts yet. A prompt keeps the system message outside the code, so it can change without a deploy.</Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Prompt</th>
                  <th>Live</th>
                  <th className="r">Versions</th>
                  <th>Team</th>
                  <th>Eval gate</th>
                  <th>Last run</th>
                </tr>
              </thead>
              <tbody>
                {prompts.map((p) => (
                  <tr key={p.id}>
                    <th scope="row">
                      <Link href={`/prompts/${p.id}`}>{p.name}</Link>
                      <div className="muted small">{p.description}</div>
                    </th>
                    <td>
                      {p.live_version === null ? (
                        <Badge tone="warn" icon="!">
                          none
                        </Badge>
                      ) : (
                        <Badge tone="good" icon="●">
                          v{p.live_version}
                        </Badge>
                      )}
                    </td>
                    <td className="r">{p.versions}</td>
                    <td>{p.team ?? <span className="muted">platform</span>}</td>
                    <td>
                      <Guard critical={p.critical} pack={guards.get(p.id)?.pack ?? false} />
                    </td>
                    <td>
                      <LastRun run={guards.get(p.id)?.last ?? null} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
