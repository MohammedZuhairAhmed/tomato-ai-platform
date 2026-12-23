import type { Metadata } from 'next';
import Link from 'next/link';
import { CreatePrompt } from '@/components/prompt-forms.tsx';
import { Badge, Card, Empty } from '@/components/ui.tsx';
import { requireUser } from '@/lib/auth.ts';
import { listPrompts } from '@/lib/data.ts';

export const metadata: Metadata = { title: 'Prompts' };

export default async function PromptsPage() {
  const { role } = await requireUser();
  const prompts = await listPrompts();
  return (
    <>
      <div className="head">
        <h1>Prompts</h1>
        <CreatePrompt disabled={role === 'viewer'} />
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
                  <th>Eval gate</th>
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
                    <td>{p.critical ? 'required' : <span className="muted">not required</span>}</td>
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
