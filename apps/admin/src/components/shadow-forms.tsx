'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { BlindPair, ShadowChoices } from '@/lib/shadow.ts';
import { useSend } from './client.ts';
import { Card, fmtInt } from './ui.tsx';
import { Dialog, FormError, WholeNumber } from './widgets.tsx';

export const StartShadow = ({ choices, disabled }: { choices: ShadowChoices; disabled: boolean }) => (
  <Dialog label="New shadow test" title="New shadow test" tone="primary" disabled={disabled}>
    {(close) => <StartShadowForm choices={choices} close={close} />}
  </Dialog>
);

const DURATIONS = [
  [0.25, '15 minutes'],
  [0.5, '30 minutes'],
  [1, '1 hour'],
  [6, '6 hours'],
  [24, '1 day'],
  [72, '3 days'],
  [168, '1 week'],
] as const;

function StartShadowForm({ choices, close }: { choices: ShadowChoices; close: () => void }) {
  const { send, busy, error } = useSend();
  const router = useRouter();
  const [teamId, setTeamId] = useState(choices.teams[0]?.id ?? '');
  const team = choices.teams.find((t) => t.id === teamId);
  // A list of allowed providers is a promise about where the data of the team goes.
  const models = choices.models.filter((m) => !team?.allowed || team.allowed.includes(m.provider));
  const [wanted, setWanted] = useState('');
  const model = models.find((m) => m.id === wanted) ?? models[0];
  const [percent, setPercent] = useState(5);
  const [agreed, setAgreed] = useState('');
  /** Ticking it counts for exactly this team and company. */
  const pair = `${teamId}/${model?.provider}`;
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = { team_id: teamId, model: model?.id, percent, daily_limit_inr: Number(f.get('limit')), hours: Number(f.get('hours')), confirm: agreed === pair };
        const made = await send<{ id: string }>('POST', '/api/admin/shadow', body, 'Shadow test started');
        if (made) router.push(`/policies/shadow/${made.id}`);
      }}
    >
      <h2>New shadow test</h2>
      <p className="muted">Customers get their normal answer. Afterwards a copy of the question goes to the model you want to try, only to measure it. Customers never see that answer, and the platform pays for it.</p>
      <div className="fields">
        <label className="field">
          <span>Team</span>
          <select value={teamId} onChange={(e) => setTeamId(e.target.value)}>
            {choices.teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Model to try</span>
          <select value={model?.id ?? ''} onChange={(e) => setWanted(e.target.value)}>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id} ({m.provider})
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="fields">
        <label className="field">
          <span>Share, percent</span>
          <WholeNumber value={percent} min={1} max={100} onChange={setPercent} />
        </label>
        <label className="field">
          <span>Daily limit, ₹</span>
          <input name="limit" type="number" min={0.01} max={10000} step="0.01" defaultValue={20} required />
        </label>
        <label className="field">
          <span>Runs for</span>
          <select name="hours" defaultValue={24}>
            {DURATIONS.map(([hours, label]) => (
              <option key={hours} value={hours}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {model && <Estimate teamId={teamId} model={model.id} percent={percent} />}
      {team && !team.stores_answers && <p className="note">This team does not store answers, so they cannot be compared side by side. Speed, cost and errors are measured.</p>}
      {team && model && (
        <label className="check">
          <input type="checkbox" required checked={agreed === pair} onChange={(e) => setAgreed(e.target.checked ? pair : '')} />
          <span>
            I agree that questions of <b>{team.name}</b> also go to <b>{model.provider_name}</b>.
            <br />
            <span className="muted small">Phone numbers, emails and other personal data are replaced first, for example by [PHONE_1].</span>
          </span>
        </label>
      )}
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || !model || agreed !== pair}>
          Start test
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Estimate({ teamId, model, percent }: { teamId: string; model: string; percent: number }) {
  const [text, setText] = useState('');
  useEffect(() => {
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/admin/shadow/estimate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ team_id: teamId, model, percent }), signal: stop.signal });
        const { estimate } = (await res.json()) as { estimate?: { inr: number; requests: number } | null };
        setText(estimate ? `At the traffic of the last 24 hours: about ${fmtInt(estimate.requests)} copies and ₹${estimate.inr.toFixed(2)} a day.` : 'The cost cannot be estimated right now.');
      } catch {
        if (!stop.signal.aborted) setText('The cost cannot be estimated right now.');
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [teamId, model, percent]);
  return <p className="note">{text || 'Working out the cost…'}</p>;
}

/** Question and two answers, without names until the vote is in. Everything is shown as plain text. */
export function CompareAnswers({ testId }: { testId: string }) {
  const { send, busy, error } = useSend();
  const [pair, setPair] = useState<BlindPair | null | undefined>(undefined);
  const [names, setNames] = useState<{ left: string; right: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new round asks for the next pair
  useEffect(() => {
    let gone = false;
    void (async () => {
      const res = await fetch(`/api/admin/shadow/${testId}/pair`).catch(() => null);
      const data = (await res?.json().catch(() => null)) as { pair?: BlindPair | null; error?: { message: string } } | null;
      if (gone) return;
      setProblem(res?.ok ? null : (data?.error?.message ?? 'The answers could not be loaded'));
      setPair(data?.pair ?? null);
      setNames(null);
    })();
    return () => {
      gone = true;
    };
  }, [testId, round]);
  const choose = async (choice: 'left' | 'right' | 'same') => {
    const r = await send<{ names: { left: string; right: string } }>('POST', `/api/admin/shadow/${testId}/vote`, { ticket: pair?.ticket, choice }, 'Vote saved');
    if (r) setNames(r.names);
  };
  return (
    <Card title="Compare answers" actions={pair && <span className="muted small">{pair.open >= 200 ? '200 or more' : fmtInt(pair.open)} left for you</span>}>
      <FormError error={problem ?? error} />
      {pair === undefined && <p className="muted">Loading…</p>}
      {pair === null && !problem && <p className="muted">Nothing to compare right now. New pairs appear as copies are made.</p>}
      {pair && (
        <>
          <div className="field">
            <span>Question</span>
            <pre className="answer">{pair.question}</pre>
          </div>
          <div className="grid2">
            {(['left', 'right'] as const).map((side) => (
              <div className="field" key={side}>
                <span>{names ? names[side] : side === 'left' ? 'Left' : 'Right'}</span>
                <pre className="answer">{pair[side]}</pre>
              </div>
            ))}
          </div>
          <div className="row">
            {names ? (
              <button type="button" className="primary" onClick={() => setRound(round + 1)}>
                Next pair
              </button>
            ) : (
              <>
                <button type="button" disabled={busy} onClick={() => void choose('left')}>
                  Left is better
                </button>
                <button type="button" disabled={busy} onClick={() => void choose('same')}>
                  About the same
                </button>
                <button type="button" disabled={busy} onClick={() => void choose('right')}>
                  Right is better
                </button>
              </>
            )}
          </div>
        </>
      )}
    </Card>
  );
}
