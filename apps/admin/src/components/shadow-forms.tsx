'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { BlindPair, ShadowChoices } from '@/lib/shadow.ts';
import { useSend } from './client.ts';
import { Badge, Card, fmtInt } from './ui.tsx';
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

type Choice = 'left' | 'right' | 'same';
type Names = Record<'left' | 'right', string>;
const CHOICES: [Choice, string][] = [
  ['left', 'Left is better'],
  ['same', 'About the same'],
  ['right', 'Right is better'],
];
/** Long enough to read two names. The line below the buttons keeps them for whoever is slower. */
const SHOW_NAMES_MS = 1400;
const FADE_MS = 200;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fetches without `useSend`: that one loads the whole page again after each save. */
async function ask<T>(path: string, body?: object): Promise<T> {
  const res = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  const data = (await res?.json().catch(() => null)) as (T & { error?: { message: string } }) | null;
  if (!res?.ok || !data) throw new Error(data?.error?.message ?? 'The answers could not be loaded');
  return data;
}

/**
 * Question and two answers, without names until the vote is in. Then the names show for a moment and the next
 * pair fades in by itself. Everything is shown as plain text.
 */
export function CompareAnswers({ testId }: { testId: string }) {
  const router = useRouter();
  const [pair, setPair] = useState<BlindPair | null | undefined>(undefined);
  const [vote, setVote] = useState<{ choice: Choice; names: Names | null } | null>(null);
  const [last, setLast] = useState<Names | null>(null);
  const [done, setDone] = useState(0);
  const [hidden, setHidden] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const gone = useRef(false);
  const path = `/api/admin/shadow/${testId}`;

  useEffect(() => {
    gone.current = false;
    ask<{ pair: BlindPair | null }>(`${path}/pair`).then(
      (d) => !gone.current && setPair(d.pair),
      (e: Error) => !gone.current && (setPair(null), setProblem(e.message)),
    );
    return () => {
      gone.current = true;
    };
  }, [path]);

  const choose = async (choice: Choice) => {
    if (!pair || vote) return;
    setProblem(null);
    setVote({ choice, names: null });
    try {
      const { names } = await ask<{ names: Names }>(`${path}/vote`, { ticket: pair.ticket, choice });
      if (gone.current) return;
      setVote({ choice, names });
      setDone((n) => n + 1);
      const [next] = await Promise.all([ask<{ pair: BlindPair | null }>(`${path}/pair`), wait(SHOW_NAMES_MS)]);
      if (gone.current) return;
      setHidden(true);
      await wait(FADE_MS);
      if (gone.current) return;
      setPair(next.pair);
      setLast(names);
      // The sum of all votes is on the page above. Once at the end is enough.
      if (!next.pair) router.refresh();
    } catch (e) {
      if (!gone.current) setProblem((e as Error).message);
    }
    if (gone.current) return;
    setVote(null);
    setHidden(false);
  };
  const names = vote?.names;
  return (
    <Card title="Compare answers" actions={pair && <span className="muted small">{done > 0 && `${fmtInt(done)} done, `}{pair.open >= 200 ? '200 or more' : fmtInt(pair.open)} left for you</span>}>
      <FormError error={problem} />
      {pair === undefined && <p className="muted">Loading…</p>}
      {pair === null && !problem && <p className="muted">{done > 0 ? 'That was the last pair. Thank you.' : 'Nothing to compare right now.'} New pairs appear as copies are made.</p>}
      {pair && (
        <div className={`stack pair ${hidden ? 'hidden' : ''}`}>
          <div className="field">
            <span>Question</span>
            <pre className="answer">{pair.question}</pre>
          </div>
          <div className="grid2">
            {(['left', 'right'] as const).map((side) => (
              <div className={`field ${names && vote.choice === side ? 'picked' : ''}`} key={side} aria-live="polite">
                <span>
                  {side === 'left' ? 'Left' : 'Right'}
                  {names && `: ${names[side]}`} {names && vote.choice === side && <Badge tone="good" icon="✓">your choice</Badge>}
                </span>
                <pre className="answer">{pair[side]}</pre>
              </div>
            ))}
          </div>
          <div className="row">
            {CHOICES.map(([choice, label]) => (
              <button key={choice} type="button" className={vote?.choice === choice ? 'primary' : undefined} disabled={vote !== null} onClick={() => void choose(choice)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
      {last && (
        <p className="muted small">
          The pair before: left was <b>{last.left}</b>, right was <b>{last.right}</b>.
        </p>
      )}
    </Card>
  );
}
