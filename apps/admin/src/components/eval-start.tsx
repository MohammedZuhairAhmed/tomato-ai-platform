'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useSend } from './client.ts';
import { Card } from './ui.tsx';
import { FormError, QuerySelect } from './widgets.tsx';

interface Props {
  prompts: { id: string; name: string }[];
  promptId: string;
  versions: { version: number; live: boolean }[];
  datasets: { id: string; name: string; cases: number }[];
  models: string[];
  /** Switched on, but the eval-runner team may not use them. */
  blocked: string[];
  disabled: boolean;
}

const toggle = <T,>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

export function StartRun({ prompts, promptId, versions, datasets, models, blocked, disabled }: Props) {
  const { send, busy, error } = useSend();
  const router = useRouter();
  const [dataset, setDataset] = useState(datasets[0]?.id ?? '');
  // The comparison people want most: the live version against the newest other one. Versions come newest first.
  const [picked, setPicked] = useState(() => {
    const live = versions.find((v) => v.live) ?? versions[1];
    return [live, versions.find((v) => v !== live)].flatMap((v) => (v ? [v.version] : []));
  });
  const [pickedModels, setPickedModels] = useState(() => models.slice(0, 2));
  const calls = (datasets.find((d) => d.id === dataset)?.cases ?? 0) * picked.length * pickedModels.length;
  return (
    <Card title="Start a run">
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const body = { dataset_id: dataset, prompt_id: promptId, versions: picked.toSorted((a, b) => a - b), models: pickedModels };
          const made = await send<{ run_id: string }>('POST', '/api/admin/evals/runs', body, 'Run started');
          if (made) router.push(`/evals/${made.run_id}`);
        }}
      >
        <fieldset disabled={disabled || busy} className="fields" style={{ alignItems: 'start' }}>
          <div className="field">
            <span>Prompt</span>
            <QuerySelect name="prompt" label="Prompt" value={promptId} options={prompts.map((p) => ({ value: p.id, label: p.name }))} />
          </div>
          <label className="field">
            <span>Dataset</span>
            <select value={dataset} onChange={(e) => setDataset(e.target.value)}>
              {datasets.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.cases} cases)
                </option>
              ))}
            </select>
          </label>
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
            {blocked.length > 0 && <span className="muted small">Not here because the eval-runner team may not use them: {blocked.join(', ')}. Allow their provider in the settings of that team.</span>}
          </div>
        </fieldset>
        <FormError error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={disabled || busy || calls === 0}>
            Start run
          </button>
          <span className="muted small">
            {disabled ? 'The viewer role cannot run evals.' : `${calls} cases to run through the gateway, paid by the eval-runner team`}
          </span>
        </div>
      </form>
    </Card>
  );
}
