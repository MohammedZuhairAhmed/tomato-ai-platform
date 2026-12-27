'use client';
import type { PolicyDefinition } from '@tomato/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { PolicyView, Preview } from '@/lib/policies.ts';
import { balance } from '@/lib/weights.ts';
import { useSend } from './client.ts';
import { Badge, Card, fmtMs } from './ui.tsx';
import { Dialog, FormError, WholeNumber } from './widgets.tsx';

interface Model {
  id: string;
  provider: string;
}
type Later = Model & { reason: string };
type Kind = PolicyDefinition['kind'];
interface TeamName {
  id: string;
  name: string;
}
const WEIGHTS = [
  ['cost', 'Cost'],
  ['speed', 'Speed'],
  ['quality', 'Quality'],
] as const;

export function PolicyForm({ policy, models, later, teams, role }: { policy: PolicyView | null; models: Model[]; later: Later[]; teams: TeamName[]; role: string }) {
  const d = policy?.definition;
  const limited = d && d.kind !== 'split' ? d : null;
  const { send, busy, error } = useSend();
  const router = useRouter();
  const [name, setName] = useState(policy?.name ?? '');
  const [description, setDescription] = useState(policy?.description ?? '');
  const [kind, setKind] = useState<Kind>(d?.kind ?? 'ordered');
  const [list, setList] = useState<string[]>(limited?.models ?? []);
  /** Only for weighted policies: a fixed order always has a list. */
  const [every, setEvery] = useState(d?.kind !== 'scored' || d.models === null);
  const [weights, setWeights] = useState(d?.kind === 'scored' ? d.weights : { cost: 50, speed: 25, quality: 25 });
  /** The weights as they were when somebody began to change one of them. */
  const base = useRef(weights);
  const [others, setOthers] = useState(d?.others ?? false);
  const [usd, setUsd] = useState(limited?.max_usd_per_m?.toString() ?? '');
  const [ms, setMs] = useState(limited?.max_first_byte_ms?.toString() ?? '');
  const [arms, setArms] = useState(() => (d?.kind === 'split' ? { a: d.arms[0].model, b: d.arms[1].model, percent: d.arms[0].percent } : { a: models[0]?.id ?? '', b: models[1]?.id ?? '', percent: 80 }));

  const sum = weights.cost + weights.speed + weights.quality;
  const needsList = kind === 'ordered' || (kind === 'scored' && !every);
  const limits = { others, max_usd_per_m: usd === '' ? null : Number(usd), max_first_byte_ms: ms === '' ? null : Number(ms) };
  const definition: PolicyDefinition =
    kind === 'split'
      ? { kind, arms: [{ model: arms.a, percent: arms.percent }, { model: arms.b, percent: 100 - arms.percent }], others }
      : kind === 'ordered'
        ? { kind, models: list, ...limits }
        : { kind, weights, models: every ? null : list, ...limits };
  const problem = needsList && list.length === 0 ? 'Choose at least one model.' : kind === 'scored' && sum !== 100 ? `The weights add up to ${sum}. They must add up to 100.` : kind === 'split' ? splitProblem(arms) : null;
  const locked = role === 'viewer';

  const move = (i: number, by: number) => {
    const next = [...list];
    next.splice(i + by, 0, ...next.splice(i, 1));
    setList(next);
  };
  const save = async () => {
    const body = { name: name.trim(), description: description.trim(), definition };
    if (policy) await send('PATCH', `/api/admin/policies/${policy.id}`, { ...body, expected_revision: policy.revision }, 'Policy saved. It applies in about a second');
    else {
      const made = await send<{ policy: { id: string } }>('POST', '/api/admin/policies', body, 'Policy created');
      if (made) router.push(`/policies/${made.policy.id}`);
    }
  };

  return (
    <div className="grid2">
      <Card title="Settings">
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem) void save();
          }}
        >
          <fieldset disabled={locked || busy} className="stack">
            <label className="field">
              <span>Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={64} pattern="[a-z0-9][a-z0-9._\-]*" placeholder="e.g. support-first" />
              <span className="muted small">Small letters, digits, dot, dash and underscore. Shown in traces and response headers.</span>
            </label>
            <label className="field">
              <span>Description (optional)</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
            </label>
            <label className="field">
              <span>Kind</span>
              <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
                <option value="ordered">Fixed order of models</option>
                <option value="scored">Weighted mix of cost, speed and quality</option>
                <option value="split">A/B test of two models</option>
              </select>
            </label>
            {kind === 'split' && <Arms arms={arms} models={models} later={later} change={setArms} />}
            {kind === 'scored' && (
              <div className="field" role="group" aria-label="Weights">
                <span>Weights, together 100</span>
                <span className="muted small">Change one, and the other two share the rest.</span>
                <div className="fields">
                  {WEIGHTS.map(([key, label]) => (
                    <label className="field" key={key}>
                      <span>{label}</span>
                      <WholeNumber
                        value={weights[key]}
                        min={0}
                        max={100}
                        onStart={() => {
                          base.current = weights;
                        }}
                        onChange={(n) => setWeights(balance(base.current, key, n))}
                      />
                    </label>
                  ))}
                </div>
                <label className="check">
                  <input type="checkbox" checked={every} onChange={(e) => setEvery(e.target.checked)} />
                  <span>Compare every model the team may use</span>
                </label>
              </div>
            )}
            {needsList && <ModelList list={list} models={models} later={later} ordered={kind === 'ordered'} max={kind === 'ordered' ? 10 : 50} change={setList} move={move} />}
            {(needsList || kind === 'split') && <NotYet later={later} />}
            {kind !== 'split' && (
              <>
            <div className="fields">
              <label className="field">
                <span>Price limit, USD per million tokens</span>
                <input type="number" min={0.0001} step="any" value={usd} onChange={(e) => setUsd(e.target.value)} placeholder="no limit" />
              </label>
              <label className="field">
                <span>Wanted first byte within (ms)</span>
                <input type="number" min={1} max={60000} step={1} value={ms} onChange={(e) => setMs(e.target.value)} placeholder="no limit" />
              </label>
            </div>
            <p className="muted small">The price counts 3 input tokens for 1 output token. A dearer model is never used. The time is a wish: if no model meets it, it is ignored.</p>
              </>
            )}
            <label className="check">
              <input type="checkbox" checked={others} onChange={(e) => setOthers(e.target.checked)} />
              <span>
                Then try all other models the team may use
                <br />
                <span className="muted small">Cheapest first, after the policy's own. Without this, a request fails when all models of the policy fail.</span>
              </span>
            </label>
          </fieldset>
          <FormError error={error} />
          {locked ? (
            <p className="muted small">The viewer role can read this but not change it.</p>
          ) : (
            <div className="row">
              <button type="submit" className="primary" disabled={busy || problem !== null}>
                {policy ? 'Save policy' : 'Create policy'}
              </button>
              {problem && <span className="muted small">{problem}</span>}
            </div>
          )}
        </form>
      </Card>
      <PreviewCard definition={problem ? null : definition} users={policy?.teams ?? []} teams={teams} />
    </div>
  );
}

interface ArmValues {
  a: string;
  b: string;
  /** Of the first model. The second gets the rest. */
  percent: number;
}
const splitProblem = ({ a, b, percent }: ArmValues): string | null =>
  !a || !b ? 'Choose two models.' : a === b ? 'Choose two different models.' : !Number.isInteger(percent) || percent < 1 || percent > 99 ? 'The share is a whole number from 1 to 99.' : null;

function Arms({ arms, models, later, change }: { arms: ArmValues; models: Model[]; later: Later[]; change: (a: ArmValues) => void }) {
  const select = (side: 'a' | 'b', label: string) => (
    <label className="field">
      <span>{label}</span>
      <select value={arms[side]} onChange={(e) => change({ ...arms, [side]: e.target.value })}>
        {!models.some((m) => m.id === arms[side]) && <option value={arms[side]}>{arms[side] || 'Choose a model'} (off or removed)</option>}
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.id} ({m.provider})
          </option>
        ))}
        <NotYetOptions later={later.filter((m) => m.id !== arms[side])} />
      </select>
    </label>
  );
  return (
    <div className="field" role="group" aria-label="The two sides">
      <div className="fields">
        {select('a', 'Model A')}
        {select('b', 'Model B')}
        <label className="field">
          <span>Share of A in percent</span>
          <WholeNumber value={arms.percent} min={1} max={99} onChange={(percent) => change({ ...arms, percent })} />
        </label>
      </div>
      <span className="muted small">
        B gets the other {100 - arms.percent} percent. A caller stays on one side. Only requests that both models could answer are compared.
      </span>
    </div>
  );
}

/** On a policy whose last test has ended. The settings can do the same, but nobody looks for a test there. */
export const NewAbTest = ({ policy, models, later, disabled }: { policy: PolicyView; models: Model[]; later: Later[]; disabled: boolean }) => (
  <Dialog label="Start a new A/B test" title="Start a new A/B test" tone="primary" disabled={disabled}>
    {(close) => <NewAbTestForm policy={policy} models={models} later={later} close={close} />}
  </Dialog>
);

function NewAbTestForm({ policy, models, later, close }: { policy: PolicyView; models: Model[]; later: Later[]; close: () => void }) {
  const { send, busy, error } = useSend();
  const now = policy.definition.kind === 'ordered' ? policy.definition.models : [];
  // The model that answers now, against the one before it, or any other.
  const a = now[0] ?? models[0]?.id ?? '';
  const [arms, setArms] = useState<ArmValues>({ a, b: now[1] ?? models.find((m) => m.id !== a)?.id ?? '', percent: 50 });
  const problem = splitProblem(arms);
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (problem) return;
        const definition: PolicyDefinition = { kind: 'split', arms: [{ model: arms.a, percent: arms.percent }, { model: arms.b, percent: 100 - arms.percent }], others: policy.definition.others };
        if (await send('PATCH', `/api/admin/policies/${policy.id}`, { definition, expected_revision: policy.revision }, 'A/B test started')) close();
      }}
    >
      <h2>Start a new A/B test</h2>
      <p className="muted">
        {policy.teams.length ? `It starts in about a second for ${policy.teams.map((t) => t.name).join(', ')}.` : 'No team uses this policy yet, so nothing is measured until one does.'} The numbers of the earlier tests stay, as versions of their own.
      </p>
      <Arms arms={arms} models={models} later={later} change={setArms} />
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || problem !== null}>
          Start the test
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
        {problem && <span className="muted small">{problem}</span>}
      </div>
    </form>
  );
}

function ModelList({ list, models, later, ordered, max, change, move }: { list: string[]; models: Model[]; later: Later[]; ordered: boolean; max: number; change: (l: string[]) => void; move: (i: number, by: number) => void }) {
  const left = models.filter((m) => !list.includes(m.id));
  const providerOf = (id: string) => models.find((m) => m.id === id)?.provider;
  return (
    <div className="field" role="group" aria-label="Models">
      <span>{ordered ? 'Models, first choice on top' : 'Models to compare'}</span>
      {list.length > 0 && (
        <ol className="models">
          {list.map((id, i) => (
            <li key={id}>
              <span className="wrap">
                {id} <span className="muted small">{providerOf(id) ?? 'off or removed'}</span>
              </span>
              <span className="row">
                {ordered && (
                  <>
                    <button type="button" disabled={i === 0} aria-label={`Move ${id} up`} onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button type="button" disabled={i === list.length - 1} aria-label={`Move ${id} down`} onClick={() => move(i, 1)}>
                      ↓
                    </button>
                  </>
                )}
                <button type="button" aria-label={`Remove ${id}`} onClick={() => change(list.filter((x) => x !== id))}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ol>
      )}
      {left.length + later.length > 0 && list.length < max && (
        <select aria-label="Add a model" value="" onChange={(e) => e.target.value && change([...list, e.target.value])}>
          <option value="">Add a model…</option>
          {left.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id} ({m.provider})
            </option>
          ))}
          <NotYetOptions later={later} />
        </select>
      )}
    </div>
  );
}

/** Greyed out below the others, so that a model that is only not ready yet does not look as if it did not exist. */
const NotYetOptions = ({ later }: { later: Later[] }) =>
  later.length === 0 ? null : (
    <optgroup label="Cannot be chosen yet">
      {later.map((m) => (
        <option key={m.id} value={m.id} disabled>
          {m.id} ({m.provider}): {m.reason}
        </option>
      ))}
    </optgroup>
  );
/** A list item of a select cannot hold a link, so the way to the missing step is here. */
const NotYet = ({ later }: { later: Later[] }) =>
  later.length === 0 ? null : (
    <div className="small muted">
      Cannot be chosen yet:
      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
        {later.map((m) => (
          <li key={m.id}>
            {m.id}: <Link href={`/providers/${m.provider}`}>{m.reason}</Link>
          </li>
        ))}
      </ul>
    </div>
  );

/** Asks the server a moment after the last change. The order comes from the function the gateways use. */
function PreviewCard({ definition, users, teams }: { definition: PolicyDefinition | null; users: TeamName[]; teams: TeamName[] }) {
  // What a policy leads to depends on the providers a team may use, so a team that uses it says more than none.
  const [team, setTeam] = useState(users[0]?.id ?? '');
  const [state, setState] = useState<{ preview: Preview | null; error: string | null }>({ preview: null, error: null });
  const body = definition && JSON.stringify({ definition, team_id: team || null });
  useEffect(() => {
    if (!body) return;
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/admin/policies/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: stop.signal });
        const data = (await res.json()) as { preview?: Preview; error?: { message: string } };
        setState({ preview: data.preview ?? null, error: data.error?.message ?? null });
      } catch {
        if (!stop.signal.aborted) setState({ preview: null, error: 'The preview could not be loaded' });
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [body]);
  const p = body ? state.preview : null;
  return (
    <Card
      title="The order right now"
      flush
      actions={
        <select aria-label="For which team" style={{ width: 'auto' }} value={team} onChange={(e) => setTeam(e.target.value)}>
          <option value="">for a team without its own list</option>
          {users.map((t) => (
            <option key={t.id} value={t.id}>
              for {t.name}, which uses it
            </option>
          ))}
          {teams
            .filter((t) => !users.some((u) => u.id === t.id))
            .map((t) => (
              <option key={t.id} value={t.id}>
                for {t.name}
              </option>
            ))}
        </select>
      }
    >
      {!body && <p className="empty">Finish the settings to see the order.</p>}
      {body && !state.preview && !state.error && <p className="empty">Loading…</p>}
      {body && state.error && (
        <p className="note bad" role="alert" style={{ margin: 14 }}>
          {state.error}
        </p>
      )}
      {p && <PreviewTable p={p} team={[...users, ...teams].find((t) => t.id === team)?.name} />}
    </Card>
  );
}

export function PreviewTable({ p, team }: { p: Preview; team?: string | undefined }) {
  return (
    <>
      {p.order.length === 0 && <p className="empty">No model is left. Choose other models or a higher price limit.</p>}
      {p.one_provider && (
        <p className="note warn" style={{ margin: 14 }}>
          Every model here belongs to one provider, so there is no fallback when that provider is down.
        </p>
      )}
      {p.speed_ignored && (
        <p className="note warn" style={{ margin: 14 }}>
          No model is as fast as wanted, so the wish is ignored right now.
        </p>
      )}
      {p.order.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th className="r">USD per M</th>
                <th className="r">First byte</th>
                <th className="r">Quality</th>
                <th className="r">Score</th>
              </tr>
            </thead>
            <tbody>
              {p.order.map((m, i) => (
                <tr key={m.id}>
                  <th scope="row">
                    {i + 1}. {m.id} {!m.own && <Badge>other</Badge>}
                    <div className="muted small">{m.provider}</div>
                  </th>
                  <td className="r num">{Number(m.usd.toFixed(4))}</td>
                  <td className="r nw">
                    {fmtMs(m.ms)}
                    <div className="muted small">{m.measured ? 'measured' : 'expected'}</div>
                  </td>
                  <td className="r num">{m.quality}</td>
                  <td className="r num">{m.score === null ? '–' : m.score.toFixed(3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {p.left_out.length > 0 && (
        <div className="body stack">
          <h3 className="small">Left out</h3>
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {p.left_out.map((m) => (
              <li key={m.id}>
                <b>{m.id}</b>: {m.reason}.
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="muted small" style={{ padding: '0 14px 14px' }}>
        {team ? `For ${team} and the providers it may use.` : 'For a team without its own list of providers.'} A provider that is down is skipped at the time of the request.
      </p>
    </>
  );
}
