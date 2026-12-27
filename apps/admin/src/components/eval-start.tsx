'use client';
import { formatInr } from '@tomato/shared/money';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { RunEstimate } from '@/lib/packs.ts';
import { useSend } from './client.ts';
import { Card } from './ui.tsx';
import { FormError, QuerySelect } from './widgets.tsx';

interface Props {
  prompts: { id: string; name: string }[];
  promptId: string;
  versions: { version: number; live: boolean }[];
  /** The prompt's own eval pack. */
  pack: { cases: number; revision: number; models: string[] } | null;
  estimate: RunEstimate | null;
  models: string[];
  /** Switched on, but the team that pays may not use them. */
  blocked: string[];
  payer: { team: string; left_mc: number; stopped: string | null };
  disabled: boolean;
}

const toggle = <T,>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

export function StartRun({ prompts, promptId, versions, pack, estimate, models, blocked, payer, disabled }: Props) {
  const { send, busy, error } = useSend();
  const router = useRouter();
  // The comparison people want most: the live version against the newest other one. Versions come newest first.
  const [picked, setPicked] = useState(() => {
    const live = versions.find((v) => v.live) ?? versions[1];
    return [live, versions.find((v) => v !== live)].flatMap((v) => (v ? [v.version] : []));
  });
  const [pickedModels, setPickedModels] = useState(() => (pack?.models ?? []).filter((m) => models.includes(m)));
  const candidates = picked.length * pickedModels.length;
  const answers = (pack?.cases ?? 0) * candidates;
  const judged = (estimate?.judged ?? 0) * candidates;
  const cost = estimate?.cost.filter((c) => picked.includes(c.version) && pickedModels.includes(c.model)).reduce((sum, c) => sum + c.mc, 0) ?? 0;
  const missing = estimate?.missing.filter((m) => picked.includes(m.version)) ?? [];
  const notAllowed = pack?.models.filter((m) => !models.includes(m)) ?? [];
  return (
    <Card title="Start a run">
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const body = { prompt_id: promptId, versions: picked.toSorted((a, b) => a - b), models: pickedModels };
          const made = await send<{ run_id: string }>('POST', '/api/admin/evals/runs', body, 'Run started');
          if (made) router.push(`/evals/${made.run_id}`);
        }}
      >
        <fieldset disabled={disabled || busy} className="fields" style={{ alignItems: 'start' }}>
          <div className="field">
            <span>Prompt</span>
            <QuerySelect name="prompt" label="Prompt" value={promptId} options={prompts.map((p) => ({ value: p.id, label: p.name }))} />
          </div>
          <div className="field">
            <span>Eval pack</span>
            <span>
              {pack ? (
                <>
                  <Link href={`/prompts/${promptId}`}>{pack.cases} cases</Link> <span className="muted">revision {pack.revision}</span>
                </>
              ) : (
                <>
                  None yet. <Link href={`/prompts/${promptId}`}>Import one</Link>
                </>
              )}
            </span>
          </div>
          <div className="field" role="group" aria-label="Versions">
            <span>Versions</span>
            {versions.slice(0, 8).map((v) => (
              <label className="check" key={v.version}>
                <input type="checkbox" checked={picked.includes(v.version)} onChange={() => setPicked(toggle(picked, v.version))} />
                <span>
                  v{v.version}
                  {v.live && <span className="muted"> live</span>}
                </span>
              </label>
            ))}
          </div>
          <div className="field" role="group" aria-label="Models">
            <span>Models</span>
            {models.map((m) => (
              <label className="check" key={m}>
                <input type="checkbox" checked={pickedModels.includes(m)} onChange={() => setPickedModels(toggle(pickedModels, m))} />
                <span>{m}</span>
              </label>
            ))}
            {blocked.length > 0 && <span className="muted small">Not here because the team {payer.team} may not use them: {blocked.join(', ')}. An editor can allow their provider in the settings of that team.</span>}
          </div>
        </fieldset>
        {missing.map((m) => (
          <p className="note warn" key={`${m.version}/${m.variable}`}>
            Version {m.version} needs the variable <code>{m.variable}</code>, which {m.cases.length === 1 ? 'one case does' : `${m.cases.length} cases do`} not have: {m.cases.slice(0, 5).join(', ')}
            {m.cases.length > 5 && ' and more'}. These cases will end as errors.
          </p>
        ))}
        {notAllowed.length > 0 && <p className="note warn">The gate also wants a result on {notAllowed.join(', ')}, which cannot be used right now.</p>}
        {payer.stopped && <p className="note bad">{payer.stopped}.</p>}
        {!payer.stopped && cost > payer.left_mc && <p className="note warn">This is more than the team has left for evals. The run would stop on the way, and can go on later.</p>}
        <FormError error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={disabled || busy || answers === 0 || payer.stopped !== null}>
            Start run
          </button>
          <span className="muted small">
            {disabled
              ? 'The viewer role cannot run evals.'
              : `${answers} answers${judged ? ` and ${judged} calls to a judge` : ''}, about ${formatInr(cost)}, paid by the team ${payer.team}, which has ${formatInr(payer.left_mc)} left for evals. A case that uses tools takes more than one call.`}
          </span>
        </div>
      </form>
    </Card>
  );
}
