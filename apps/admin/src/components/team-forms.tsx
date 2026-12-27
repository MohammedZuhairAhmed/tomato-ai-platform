'use client';
import { MC_PER_INR } from '@tomato/shared/money';
import { type ReactNode, useState } from 'react';
import type { TeamDetail } from '@/lib/data.ts';
import type { PolicyOption } from '@/lib/policies.ts';
import { useSend } from './client.ts';
import { KeyOnce } from './key-once.tsx';
import { Card } from './ui.tsx';
import { Dialog, FormError, ReasonField } from './widgets.tsx';

type Team = TeamDetail['team'];
const POLICIES = [
  ['cheapest', 'Cheapest'],
  ['fastest', 'Fastest'],
  ['best_quality', 'Best quality'],
] as const;

export const PolicySelect = (p: { name?: string; defaultValue?: string; value?: string; label?: string; custom: PolicyOption[]; onChange?: (v: string) => void }) => (
  <select name={p.name} defaultValue={p.defaultValue} value={p.value} aria-label={p.label} onChange={p.onChange && ((e) => p.onChange?.(e.target.value))}>
    <optgroup label="Standard">
      {POLICIES.map(([value, label]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </optgroup>
    {p.custom.length > 0 && (
      <optgroup label="Custom">
        {p.custom.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </optgroup>
    )}
  </select>
);

/** A chosen policy that names models this team cannot reach still works, but not as it reads. */
const BlockedModels = ({ chosen, custom }: { chosen: string[]; custom: PolicyOption[] }) =>
  custom
    .filter((c) => chosen.includes(c.id) && c.blocked.length > 0)
    .map((c) => (
      <p className="note warn small" key={c.id}>
        This team cannot use {c.blocked.join(', ')} from the policy {c.name}. It is skipped.
      </p>
    ));

/** Blank means "no limit", which the API spells null. */
const optionalNumber = (f: FormData, name: string): number | null => {
  const v = String(f.get(name) ?? '').trim();
  return v === '' ? null : Number(v);
};

/** One settings card that saves its own fields with PATCH. */
export function PatchForm({
  team, title, allowed, role, build, children, actions,
}: {
  team: Team;
  title: string;
  allowed: boolean;
  role: string;
  build: (f: FormData) => Record<string, unknown> | string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const { send, busy, error } = useSend();
  const [invalid, setInvalid] = useState<string | null>(null);
  return (
    <Card title={title} actions={actions}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const body = build(new FormData(e.currentTarget));
          setInvalid(typeof body === 'string' ? body : null);
          if (typeof body !== 'string') void send('PATCH', `/api/admin/teams/${team.id}`, body, `${title} saved`);
        }}
      >
        <fieldset disabled={!allowed || busy}>{children}</fieldset>
        <FormError error={invalid ?? error} />
        {allowed ? (
          <div>
            <button type="submit" className="primary" disabled={busy}>
              Save
            </button>
          </div>
        ) : (
          <p className="muted small">The {role} role can read this but not change it.</p>
        )}
      </form>
    </Card>
  );
}

export function RoutingForm({ team, role, custom }: { team: Team; role: string; custom: PolicyOption[] }) {
  const [policy, setPolicy] = useState<string>(team.routing.default);
  const [routes, setRoutes] = useState(Object.entries(team.routing.routes).map(([name, policy], id) => ({ id, name, policy: policy as string })));
  const change = (id: number, part: { name?: string; policy?: string }) => setRoutes(routes.map((r) => (r.id === id ? { ...r, ...part } : r)));
  return (
    <PatchForm
      team={team}
      title="Routing"
      role={role}
      allowed={role !== 'viewer'}
      build={() =>
        new Set(routes.map((r) => r.name)).size < routes.length
          ? 'Two routes have the same name'
          : { routing: { default: policy, routes: Object.fromEntries(routes.map((r) => [r.name.trim(), r.policy])) } }
      }
    >
      <label className="field">
        <span>Default policy</span>
        <PolicySelect value={policy} custom={custom} onChange={setPolicy} />
        <span className="muted small">Used for "auto" and every model name the gateway does not know.</span>
      </label>
      <div className="field">
        <span>Named routes</span>
        <span className="muted small">A request picks a route by sending its name as the model.</span>
        {routes.map((r) => (
          <div className="line" key={r.id}>
            <input aria-label="Route name" placeholder="e.g. triage" value={r.name} required onChange={(e) => change(r.id, { name: e.target.value })} />
            <PolicySelect label="Route policy" value={r.policy} custom={custom} onChange={(policy) => change(r.id, { policy })} />
            <button type="button" onClick={() => setRoutes(routes.filter((x) => x.id !== r.id))}>
              Remove
            </button>
          </div>
        ))}
        <div>
          <button type="button" onClick={() => setRoutes([...routes, { id: Math.max(-1, ...routes.map((r) => r.id)) + 1, name: '', policy: 'cheapest' }])}>
            Add route
          </button>
        </div>
      </div>
      <BlockedModels chosen={[policy, ...routes.map((r) => r.policy)]} custom={custom} />
    </PatchForm>
  );
}

export function LimitsForm({ team, role }: { team: Team; role: string }) {
  return (
    <PatchForm
      team={team}
      title="Limits"
      role={role}
      allowed={role === 'admin'}
      build={(f) => ({ rpm: Number(f.get('rpm')), tpm: optionalNumber(f, 'tpm'), max_output_tokens: optionalNumber(f, 'max') })}
    >
      <div className="fields">
        <label className="field">
          <span>Requests per minute, per key</span>
          <input name="rpm" type="number" min={0} max={100000} defaultValue={team.rpm} required />
        </label>
        <label className="field">
          <span>Tokens per minute</span>
          <input name="tpm" type="number" min={1} defaultValue={team.tpm ?? ''} placeholder="no limit" />
        </label>
        <label className="field">
          <span>Output tokens per request</span>
          <input name="max" type="number" min={1} max={200000} defaultValue={team.max_output_tokens ?? ''} placeholder="no limit" />
        </label>
      </div>
    </PatchForm>
  );
}

export function TopicsForm({ team, role }: { team: Team; role: string }) {
  return (
    <PatchForm
      team={team}
      title="Blocked topics"
      role={role}
      allowed={role !== 'viewer'}
      build={(f) => ({ blocked_topics: String(f.get('topics')).split('\n').map((t) => t.trim()).filter(Boolean) })}
    >
      <label className="field">
        <span>One topic per line</span>
        <textarea name="topics" rows={5} defaultValue={team.blocked_topics.join('\n')} placeholder={'politics\ngambling'} />
        <span className="muted small">
          A message that contains the topic, or a close word for a common one ("vote" for politics), is refused with 400. It matches words, not meaning.
        </span>
      </label>
    </PatchForm>
  );
}

export function CacheForm({ team, role, actions }: { team: Team; role: string; actions: ReactNode }) {
  return (
    <PatchForm
      team={team}
      title="Semantic cache"
      role={role}
      allowed={role !== 'viewer'}
      actions={actions}
      build={(f) => ({ cache: { enabled: f.get('enabled') === 'on', ttl_s: Math.round(Number(f.get('minutes')) * 60), threshold: Number(f.get('threshold')) } })}
    >
      <label className="check">
        <input name="enabled" type="checkbox" defaultChecked={team.cache.enabled} />
        <span>Answer repeated questions from this team's own cache</span>
      </label>
      <div className="fields">
        <label className="field">
          <span>Keep answers for (minutes)</span>
          <input name="minutes" type="number" min={0} max={10080} step="any" defaultValue={team.cache.ttl_s / 60} required />
        </label>
        <label className="field">
          <span>Similarity needed (0.5 to 1)</span>
          <input name="threshold" type="number" min={0.5} max={1} step="0.001" defaultValue={team.cache.threshold} required />
        </label>
      </div>
      <p className="muted small">A higher similarity means fewer hits and less risk of a wrong answer.</p>
    </PatchForm>
  );
}

export interface ProviderOption {
  id: string;
  /** What a team without its own list may use. */
  open: boolean;
  enabled: boolean;
}

export function FlagsForm({ team, role, providers }: { team: Team; role: string; providers: ProviderOption[] }) {
  const usual = providers.filter((p) => p.open).map((p) => p.id);
  const flags = [
    ['registry_only', 'Only registry prompts', 'Refuse system messages sent by the client.', team.registry_only],
    ['pii_rehydrate', 'Restore personal data in answers', 'Placeholders become the real values again, for the caller only.', team.pii_rehydrate],
    ['payload_logging', 'Store redacted prompts and answers', 'Off keeps only metadata in traces.', team.payload_logging],
  ] as const;
  return (
    <PatchForm
      team={team}
      title="Behaviour"
      role={role}
      allowed={role !== 'viewer'}
      build={(f) => {
        const allowed = f.getAll('provider');
        if (allowed.length === 0) return 'Allow at least one provider';
        const schemaText = String(f.get('schema')).trim();
        let output_schema: unknown = null;
        try {
          if (schemaText) output_schema = JSON.parse(schemaText);
        } catch {
          return 'The output schema is not valid JSON';
        }
        return {
          ...Object.fromEntries(flags.map(([name]) => [name, f.get(name) === 'on'])),
          // Exactly the usual ones means "no list", so a provider that is opened to all teams later is allowed too.
          allowed_providers: allowed.length === usual.length && usual.every((p) => allowed.includes(p)) ? null : allowed,
          output_schema,
        };
      }}
    >
      {flags.map(([name, label, hint, value]) => (
        <label className="check" key={name}>
          <input name={name} type="checkbox" defaultChecked={value} />
          <span>
            {label}
            <br />
            <span className="muted small">{hint}</span>
          </span>
        </label>
      ))}
      <fieldset>
        <legend>Allowed providers</legend>
        <div className="row" style={{ gap: 16 }}>
          {providers.map((p) => (
            <label className="check" key={p.id}>
              <input name="provider" type="checkbox" value={p.id} defaultChecked={team.allowed_providers === null ? p.open : team.allowed_providers.includes(p.id)} />
              <span>
                {p.id}
                {!p.enabled && <span className="muted small"> off</span>}
              </span>
            </label>
          ))}
        </div>
        <p className="muted small">The prompts of this team are only sent to the providers that are ticked.</p>
      </fieldset>
      <label className="field">
        <span>Output JSON schema (optional)</span>
        <textarea name="schema" rows={4} className="mono" defaultValue={team.output_schema ? JSON.stringify(team.output_schema, null, 2) : ''} />
        <span className="muted small">Every answer of this team must match it. A bad answer gets one automatic repair.</span>
      </label>
    </PatchForm>
  );
}

export function BudgetEdit({ teamId, limit, disabled }: { teamId: string; limit: TeamDetail['limits'][number]; disabled: boolean }) {
  return (
    <Dialog label="Change limit" title={`Change the ${limit.period} budget`} disabled={disabled}>
      {(close) => <BudgetEditForm teamId={teamId} limit={limit} close={close} />}
    </Dialog>
  );
}

function BudgetEditForm({ teamId, limit, close }: { teamId: string; limit: TeamDetail['limits'][number]; close: () => void }) {
  const { send, busy, error } = useSend();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = { period: limit.period, limit_inr: optionalNumber(f, 'inr'), limit_tokens: optionalNumber(f, 'tokens'), eval_inr: optionalNumber(f, 'inr') === null ? null : optionalNumber(f, 'evals'), reason: f.get('reason') };
        if (await send('PUT', `/api/admin/teams/${teamId}/budgets`, body, 'Budget saved. It applies in a second or two')) close();
      }}
    >
      <h2>Change the {limit.period} budget</h2>
      <p className="muted">Applies now and to every later period. Leave a limit blank for no limit. Evals stop at their part, and what they do not use stays for normal requests. 0 switches evals off.</p>
      <div className="fields">
        <label className="field">
          <span>Limit in ₹</span>
          <input name="inr" type="number" min={0} step="any" defaultValue={limit.limit_mc === null ? '' : limit.limit_mc / MC_PER_INR} placeholder="no limit" />
        </label>
        <label className="field">
          <span>Limit in tokens</span>
          <input name="tokens" type="number" min={0} defaultValue={limit.limit_tokens ?? ''} placeholder="no limit" />
        </label>
        <label className="field">
          <span>Of this, for evals ₹</span>
          <input name="evals" type="number" min={0} step="any" defaultValue={limit.eval_limit_mc === null ? '' : limit.eval_limit_mc / MC_PER_INR} placeholder="a tenth" />
        </label>
      </div>
      <ReasonField required={false} />
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save limit
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function TopUp({ teamId, period, disabled }: { teamId: string; period: string; disabled: boolean }) {
  return (
    <Dialog label="Top up" title={`Top up the ${period} budget`} disabled={disabled}>
      {(close) => <TopUpForm teamId={teamId} period={period} close={close} />}
    </Dialog>
  );
}

function TopUpForm({ teamId, period, close }: { teamId: string; period: string; close: () => void }) {
  const { send, busy, error } = useSend();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = { period, amount_inr: Number(f.get('amount')), reason: f.get('reason') };
        if (await send('POST', `/api/admin/teams/${teamId}/top-up`, body, 'Top-up sent. It applies in a second or two')) close();
      }}
    >
      <h2>Top up the {period} budget</h2>
      <p className="muted">Extra money for the current period only. It pays off debt first.</p>
      <label className="field">
        <span>Amount in ₹</span>
        <input name="amount" type="number" min={0.01} step="0.01" required />
      </label>
      <ReasonField required={false} />
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Add money
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function CreateKey({ teamId, disabled }: { teamId: string; disabled: boolean }) {
  return (
    <Dialog label="New key" title="New API key" disabled={disabled}>
      {(close) => <CreateKeyForm teamId={teamId} close={close} />}
    </Dialog>
  );
}

function CreateKeyForm({ teamId, close }: { teamId: string; close: () => void }) {
  const { send, busy, error } = useSend();
  const [apiKey, setApiKey] = useState<string | null>(null);
  if (apiKey) return <KeyOnce apiKey={apiKey} close={close} />;
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const made = await send<{ api_key: string }>('POST', `/api/admin/teams/${teamId}/keys`, { name: f.get('name'), rpm: optionalNumber(f, 'rpm') }, 'Key created');
        if (made) setApiKey(made.api_key);
      }}
    >
      <h2>New API key</h2>
      <label className="field">
        <span>Name</span>
        <input name="name" required maxLength={60} placeholder="e.g. production" />
      </label>
      <label className="field">
        <span>Requests per minute</span>
        <input name="rpm" type="number" min={0} max={100000} placeholder="same as the team" />
      </label>
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Create key
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
