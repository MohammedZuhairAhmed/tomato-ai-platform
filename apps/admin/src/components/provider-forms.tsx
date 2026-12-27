'use client';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import type { ModelView, ProviderChoice, ProviderView } from '@/lib/providers.ts';
import { useSend } from './client.ts';
import { Badge, Card, Empty, fmtInt } from './ui.tsx';
import { ConfirmAction, Dialog, FormError, LocalTime } from './widgets.tsx';

const names = (l: { name: string }[]): string => l.map((x) => x.name).join(', ');
/** Who notices when this provider or one of its models goes away. */
export const usersOf = (p: ProviderView): string =>
  [p.teams.length ? `Teams that list it: ${names(p.teams)}.` : p.access === 'all' ? 'It is open to all teams.' : 'No team lists it.', p.policies.length ? `Policies that name its models: ${names(p.policies)}.` : ''].filter(Boolean).join(' ');

const LimitField = ({ value }: { value: string | undefined }) => (
  <label className="field">
    <span>Name of the output limit</span>
    <select name="max_tokens_field" defaultValue={value ?? 'max_tokens'}>
      <option value="max_tokens">max_tokens (most servers)</option>
      <option value="max_completion_tokens">max_completion_tokens</option>
    </select>
  </label>
);

export const AddProvider = ({ choices, custom, disabled }: { choices: ProviderChoice[]; custom: boolean; disabled: boolean }) => (
  <div className="row">
    {custom && (
      <Dialog label="Add by address" title="Add a provider by its address" disabled={disabled}>
        {(close) => <AddProviderForm close={close} />}
      </Dialog>
    )}
    <Dialog label="Add provider" title="Add a provider" tone="primary" disabled={disabled}>
      {(close) => <ProviderCards choices={choices} close={close} />}
    </Dialog>
  </div>
);

const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumSignificantDigits: 3 });
/** Per million tokens. */
const inr = (usd: number, fx: number): string => rupees.format(usd * fx);

/** The list in the code. Nothing to type in: address, models, abilities and prices come with it. */
function ProviderCards({ choices, close }: { choices: ProviderChoice[]; close: () => void }) {
  const { send, busy, error } = useSend();
  const router = useRouter();
  return (
    <div className="stack">
      <h2>Add a provider</h2>
      <p className="muted">Its models and prices come with it. Everything starts switched off, and nothing is sent there before you enter a key.</p>
      {choices.map((c) => (
        <section key={c.id} className="choice stack" aria-label={c.name}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h3>{c.name}</h3>
            {c.added ? (
              <Badge>Already there</Badge>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={busy}
                aria-label={`Add ${c.name}`}
                onClick={async () => {
                  const made = await send<{ provider: { id: string } }>('POST', '/api/admin/providers', { id: c.id }, `${c.name} added. It is still switched off`);
                  if (made) router.push(`/providers/${made.provider.id}`);
                }}
              >
                Add
              </button>
            )}
          </div>
          <ul className="small">
            {c.models.map((m) => (
              <li key={m.id}>
                <b>{m.id}</b>: input {inr(m.usd.input, c.fx)}, output {inr(m.usd.output, c.fx)}{' '}
                <span className="muted">
                  (${m.usd.input} / ${m.usd.output})
                </span>
              </li>
            ))}
          </ul>
          <p className="muted small">
            Per million tokens. Read on {c.source.checkedOn} at{' '}
            <a href={c.source.url} target="_blank" rel="noreferrer">
              {new URL(c.source.url).hostname}
            </a>
            .
          </p>
        </section>
      ))}
      <FormError error={error} />
      <div className="row">
        <button type="button" onClick={close}>
          Close
        </button>
      </div>
    </div>
  );
}

function AddProviderForm({ close }: { close: () => void }) {
  const { send, busy, error } = useSend();
  const router = useRouter();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = { id: f.get('id'), name: f.get('name'), base_url: f.get('base_url'), settings: { max_tokens_field: f.get('max_tokens_field') } };
        const made = await send<{ provider: { id: string } }>('POST', '/api/admin/providers', body, 'Provider saved. It is still switched off');
        if (made) router.push(`/providers/${made.provider.id}`);
      }}
    >
      <h2>Add a provider</h2>
      <p className="muted">For a company whose API speaks the OpenAI Chat Completions format. Nothing is sent there until you switch it on.</p>
      <div className="fields">
        <label className="field">
          <span>Name</span>
          <input name="name" required maxLength={60} placeholder="e.g. Acme AI" />
        </label>
        <label className="field">
          <span>Id</span>
          <input name="id" required pattern="[a-z][a-z0-9\-]{1,30}" maxLength={31} placeholder="e.g. acme" />
        </label>
      </div>
      <p className="muted small">The id appears in traces and in the chaos header. It cannot be changed later.</p>
      <label className="field">
        <span>Address</span>
        <input name="base_url" type="url" required maxLength={300} placeholder="https://api.example.com/v1" />
        <span className="muted small">Up to and without /chat/completions. Only https and only public addresses.</span>
      </label>
      <LimitField value={undefined} />
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save, switched off
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** What is still missing before teams can use a new provider. */
export function Steps({ p }: { p: ProviderView }) {
  const usable = p.keys.some((k) => k.state === 'in_use' || k.state === 'spare');
  const checked = p.models.some((m) => m.check?.ok && m.check_is_current);
  const on = p.enabled && p.models.some((m) => m.enabled);
  const open = p.access === 'all' || p.teams.length > 0;
  const steps: [string, boolean][] = p.list
    ? [['Enter a key that works', usable], ['Check the models', checked], ['Switch on a model and the provider', on], ['Choose who may use it', open]]
    : [
    ['Name and address', true],
    ['A key that works', usable],
    ['A model with its price', p.models.length > 0],
    ['A check that has passed', checked],
    ['The model and the provider are switched on', on],
    [p.access === 'all' ? 'Open to all teams' : 'Teams that may use it', open],
  ];
  if (steps.every(([, done]) => done)) return null;
  const next = steps.findIndex(([, done]) => !done);
  return (
    <Card title="Steps until teams can use it">
      <ol className="steps">
        {steps.map(([label, done], i) => (
          <li key={label} aria-current={i === next ? 'step' : undefined}>
            <span aria-hidden="true">{done ? '✓' : i + 1}</span> {label}
            <span className="sr-only">{done ? ' (done)' : i === next ? ' (next)' : ' (open)'}</span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

export function ProviderSwitch({ p, admin }: { p: ProviderView; admin: boolean }) {
  const ready = p.allowed && p.models.some((m) => m.enabled);
  const path = `/api/admin/providers/${p.id}`;
  return p.enabled ? (
    <ConfirmAction
      label="Switch off"
      title={`Switch off ${p.name}?`}
      text={`New requests stop going there in about a second. Streams that are running finish. ${usersOf(p)}`}
      confirm="Switch off"
      method="PATCH"
      path={path}
      body={{ enabled: false, expected_revision: p.revision }}
      tone="danger"
      done="Provider switched off"
      disabled={!admin}
    />
  ) : (
    <ConfirmAction
      label="Switch on"
      title={`Switch on ${p.name}?`}
      text={`Teams that may use it can reach its models in about a second. ${usersOf(p)}`}
      confirm="Switch on"
      method="PATCH"
      path={path}
      body={{ enabled: true, expected_revision: p.revision }}
      tone="primary"
      done="Provider switched on"
      disabled={!admin || !ready}
    />
  );
}

export const DeleteProvider = ({ p, admin }: { p: ProviderView; admin: boolean }) => (
  <ConfirmAction
    label="Delete provider"
    title={`Delete ${p.name}?`}
    text={`Its keys are deleted and its models can no longer be used. Old traces and charges stay. ${p.list ? 'You can add it again from the list, then with new keys and new checks.' : 'The names are not used again.'} ${usersOf(p)}`}
    confirm="Delete provider"
    method="DELETE"
    path={`/api/admin/providers/${p.id}`}
    tone="danger"
    done="Provider deleted"
    next="/providers"
    disabled={!admin}
  />
);

/** What the code says about a provider of the list. */
export const ListedSettings = ({ p }: { p: ProviderView }) => (
  <Card title="Settings">
    <div className="stack">
      <div className="field">
        <span>Address</span>
        <span className="mono wrap">{p.base_url}</span>
      </div>
      {p.list && (
        <div className="field">
          <span>Prices and address read</span>
          <span>
            {p.list.source.checkedOn}, at{' '}
            <a className="wrap" href={p.list.source.url} target="_blank" rel="noreferrer">
              {p.list.source.url}
            </a>
          </span>
        </div>
      )}
      <p className="muted small">Address, model names and abilities come from the list in the code and cannot be changed here. Price, quality and expected speed can.</p>
    </div>
  </Card>
);

export function ProviderSettingsForm({ p, admin }: { p: ProviderView; admin: boolean }) {
  const { send, busy, error } = useSend();
  const [url, setUrl] = useState(p.base_url ?? '');
  const moved = url !== p.base_url;
  return (
    <Card title="Settings">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const body = { name: f.get('name'), ...(moved ? { base_url: url } : {}), settings: { max_tokens_field: f.get('max_tokens_field') }, expected_revision: p.revision };
          void send('PATCH', `/api/admin/providers/${p.id}`, body, 'Settings saved');
        }}
      >
        <fieldset disabled={!admin || busy} className="stack">
          <label className="field">
            <span>Name</span>
            <input name="name" defaultValue={p.name} required maxLength={60} />
          </label>
          <label className="field">
            <span>Address</span>
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} required maxLength={300} />
          </label>
          {moved && <p className="note warn">A new address switches the provider off and deletes its keys, because they were meant for the old one. You then enter them again and check the models again.</p>}
          <LimitField value={p.settings.max_tokens_field} />
          <p className="muted small">Changing the name of the output limit switches its models off until they are checked again.</p>
        </fieldset>
        <FormError error={error} />
        {admin ? (
          <div>
            <button type="submit" className="primary" disabled={busy}>
              Save
            </button>
          </div>
        ) : (
          <p className="muted small">Only an admin can change this.</p>
        )}
      </form>
    </Card>
  );
}

interface Team {
  id: string;
  name: string;
}
/** A list that opens, with a search and one box per team. */
function TeamPicker({ all, chosen, change }: { all: Team[]; chosen: ReadonlySet<string>; change: (ids: Set<string>) => void }) {
  const [query, setQuery] = useState('');
  const found = all.filter((t) => t.name.toLowerCase().includes(query.trim().toLowerCase()));
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    change(next);
  };
  const names_ = names(all.filter((t) => chosen.has(t.id)));
  return (
    <details className="picker">
      <summary>
        <span className="wrap">{names_ || 'Choose teams'}</span>
      </summary>
      <div className="stack">
        {all.length > 8 && <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} placeholder="Search a team" aria-label="Search a team" />}
        <div className="options" role="group" aria-label="Teams">
          {found.map((t) => (
            <label className="check" key={t.id}>
              <input type="checkbox" checked={chosen.has(t.id)} onChange={() => toggle(t.id)} />
              <span className="wrap">{t.name}</span>
            </label>
          ))}
          {found.length === 0 && <span className="muted small">No team has this name.</span>}
        </div>
      </div>
    </details>
  );
}

export function AccessForm({ p, all, admin }: { p: ProviderView; all: Team[]; admin: boolean }) {
  const { send, busy, error } = useSend();
  const [access, setAccess] = useState(p.access);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(p.teams.map((t) => t.id)));
  const before = new Set(p.teams.map((t) => t.id));
  const add = [...chosen].filter((id) => !before.has(id));
  const remove = [...before].filter((id) => !chosen.has(id));
  const moved = access === 'chosen' && add.length + remove.length > 0;
  const opens = access === 'all' && p.access !== 'all';
  return (
    <Card title="Who may use it">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          // Only what was changed here, so a team that somebody else saves at the same time is left alone.
          const body = { ...(access === p.access ? {} : { access }), ...(moved ? { teams: { add, remove } } : {}), expected_revision: p.revision };
          void send('PATCH', `/api/admin/providers/${p.id}`, body, 'Access saved');
        }}
      >
        <fieldset disabled={!admin || busy} className="stack">
          <label className="check">
            <input type="radio" name="access" checked={access === 'chosen'} onChange={() => setAccess('chosen')} />
            <span>
              Chosen teams
              <br />
              <span className="muted small">Only the teams you choose here. It is the same setting as "Allowed providers" of a team.</span>
            </span>
          </label>
          {access === 'chosen' && <TeamPicker all={all} chosen={chosen} change={setChosen} />}
          {access === 'chosen' && add.length > 0 && <p className="muted small">The prompts of {add.length === 1 ? 'this team' : 'these teams'} can then be sent to {p.name}, besides the providers they use today.</p>}
          <label className="check">
            <input type="radio" name="access" checked={access === 'all'} onChange={() => setAccess('all')} />
            <span>
              All teams
              <br />
              <span className="muted small">Every team without a list of its own, teams made by the test hook included.</span>
            </span>
          </label>
          {access === 'all' && (
            <p className="note warn">
              The prompts of all these teams can then be sent to {p.name} ({p.base_url}). A team on "cheapest" goes there as soon as it is the cheapest.
            </p>
          )}
        </fieldset>
        <FormError error={error} />
        {admin && (
          <div>
            <button type="submit" className={opens ? 'danger' : 'primary'} disabled={busy || (access === p.access && !moved)}>
              {opens ? 'Open to all teams' : 'Save'}
            </button>
          </div>
        )}
      </form>
    </Card>
  );
}

// ---------- models ----------

const ABILITIES = [
  ['tools', 'Tools (function calls)', true],
  ['jsonSchema', 'JSON schema for the answer', true],
  ['sampling', 'temperature and top_p', true],
  ['stop', 'Stop sequences', true],
  ['reasoningEffort', 'reasoning_effort', false],
  ['reasoningOff', 'Switch reasoning off (sends reasoning_effort: none). GPT-6 models need it for tools and temperature', false],
  ['alwaysThinks', 'Always thinks first, so it gets more room than the limit of the caller. Claude Sonnet and Opus do', false],
  ['forcedToolChoice', 'A tool call can be forced. Claude Sonnet and Opus refuse that', true],
] as const;

export function Models({ p, admin }: { p: ProviderView; admin: boolean }) {
  return (
    <Card title="Models" flush actions={p.list ? <ListedActions p={p} admin={admin} /> : <ModelDialog p={p} m={null} disabled={!admin} />}>
      {p.models.length === 0 ? (
        <Empty>No model yet. A model needs a price, because every request is charged.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th className="r">Input / cached / output, per million</th>
                <th className="r">Quality</th>
                <th>State</th>
                <th>Last check</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.models.map((m) => (
                <ModelRow key={m.id} p={p} m={m} admin={admin} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function ModelRow({ p, m, admin }: { p: ProviderView; m: ModelView; admin: boolean }) {
  const { send, busy, error } = useSend();
  const [checking, setChecking] = useState(false);
  const path = `/api/admin/providers/${p.id}/models/${m.id}`;
  const passed = m.check?.ok === true && m.check_is_current;
  return (
    <tr>
      <th scope="row" style={{ minWidth: 130 }}>
        {m.id}
        <div className="muted small mono wrap">{m.upstream_id}</div>
      </th>
      <td className="r num">
        {m.price ? <Price usd={m.price} fx={p.fx} /> : <Badge tone="bad">no price</Badge>}
        {m.list_price && (
          <div className="stack" style={{ gap: 4, marginTop: 6, justifyItems: 'end' }}>
            <span className="muted small">The list has another price:</span>
            <Price usd={m.list_price} fx={p.fx} />
            <button
              type="button"
              disabled={!admin || busy}
              onClick={() => {
                const { input, output, cached, cacheWrite: cache_write } = m.list_price as NonNullable<ModelView['list_price']>;
                void send('PATCH', path, { price: { input, output, cached, cache_write }, expected_revision: p.revision }, 'List price saved');
              }}
            >
              Use the list price
            </button>
          </div>
        )}
      </td>
      <td className="r num">{m.quality_rank}</td>
      <td>{m.enabled ? <Badge tone="good" icon="●">On</Badge> : <Badge>Off</Badge>}</td>
      <td>
        <CheckResult m={m} />
        <FormError error={error} />
      </td>
      <td>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            disabled={!admin || busy}
            onClick={async () => {
              setChecking(true);
              await send('POST', `${path}/check`, {}, 'Check finished');
              setChecking(false);
            }}
          >
            {checking ? 'Checking…' : 'Check'}
          </button>
          <button type="button" className={m.enabled ? '' : 'primary'} disabled={!admin || busy || (!m.enabled && !passed)} onClick={() => void send('PATCH', path, { enabled: !m.enabled, expected_revision: p.revision }, m.enabled ? 'Model switched off' : 'Model switched on')}>
            {m.enabled ? 'Switch off' : 'Switch on'}
          </button>
          <ModelDialog p={p} m={m} disabled={!admin} />
          <ConfirmAction
            label="Delete"
            title={`Delete ${m.id}?`}
            text={`It can no longer be used${p.list ? '. You can add it again from the list' : ', and its name is not used again'}. Old traces and charges stay. ${p.policies.length ? `Policies that name models of this provider: ${names(p.policies)}.` : ''}`}
            confirm="Delete model"
            method="DELETE"
            path={path}
            tone="danger"
            done="Model deleted"
            disabled={!admin}
          />
        </div>
      </td>
    </tr>
  );
}

const Price = ({ usd, fx }: { usd: { input: number; cached: number; output: number }; fx: number }) => (
  <>
    <div className="nw">{[usd.input, usd.cached, usd.output].map((x) => inr(x, fx)).join(' / ')}</div>
    <div className="muted small nw">${[usd.input, usd.cached, usd.output].join(' / ')}</div>
  </>
);

/** As many as one minute allows. The gateway refuses more, because each check is a paid call. */
const CHECKS_AT_ONCE = 10;
function ListedActions({ p, admin }: { p: ProviderView; admin: boolean }) {
  const { send, busy, error } = useSend();
  const [at, setAt] = useState<string | null>(null);
  const passed = (m: ModelView) => m.check?.ok === true && m.check_is_current;
  const open = p.models.filter((m) => !passed(m));
  const ready = p.models.filter((m) => passed(m) && !m.enabled);
  const path = `/api/admin/providers/${p.id}`;
  const usable = p.keys.some((k) => k.state === 'in_use' || k.state === 'spare');
  const checkAll = async () => {
    for (const m of open.slice(0, CHECKS_AT_ONCE)) {
      setAt(m.id);
      if (!(await send('POST', `${path}/models/${m.id}/check`, {}))) break;
    }
    setAt(null);
  };
  return (
    <div className="row">
      <FormError error={error} />
      {p.list && p.list.new_models.length > 0 && (
        <button type="button" disabled={!admin || busy} onClick={() => void send('POST', `${path}/new-models`, {}, 'Models added, switched off')}>
          Add new models ({fmtInt(p.list.new_models.length)})
        </button>
      )}
      {open.length > 0 && (
        <button type="button" className={usable ? 'primary' : ''} disabled={!admin || busy || at !== null || !usable} onClick={() => void checkAll()}>
          {at ? `Checking ${at}…` : 'Check all models'}
        </button>
      )}
      {ready.length > 0 && (
        <button type="button" className="primary" disabled={!admin || busy || at !== null} onClick={() => void send('POST', `${path}/switch-on`, { expected_revision: p.revision }, 'Models switched on')}>
          Switch on all that passed
        </button>
      )}
    </div>
  );
}

function CheckResult({ m }: { m: ModelView }) {
  if (!m.check) return <span className="muted">not checked yet</span>;
  return (
    <div className="stack" style={{ gap: 4, minWidth: 130 }}>
      <span>
        {!m.check_is_current ? <Badge tone="warn" icon="!">Settings changed since</Badge> : m.check.ok ? <Badge tone="good" icon="✓">Passed</Badge> : <Badge tone="bad" icon="✕">Failed</Badge>}{' '}
        {m.checked_at && (
          <span className="muted small">
            <LocalTime at={m.checked_at} />
          </span>
        )}
      </span>
      <ul className="scores small">
        {m.check.steps.map((s) => (
          <li key={s.step} className={s.ok ? 'ok' : 'no'}>
            <span aria-hidden="true">{s.ok ? '✓' : '✕'}</span> {s.step}
            {!s.ok && <span className="wrap">: {s.detail}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

const ModelDialog = ({ p, m, disabled }: { p: ProviderView; m: ModelView | null; disabled: boolean }) => (
  <Dialog label={m ? 'Edit' : 'Add model'} title={m ? `Edit ${m.id}` : 'Add a model'} tone={m ? undefined : 'primary'} disabled={disabled}>
    {(close) => <ModelForm p={p} m={m} close={close} />}
  </Dialog>
);

const optional = (f: FormData, name: string): number | undefined => {
  const v = String(f.get(name) ?? '').trim();
  return v === '' ? undefined : Number(v);
};
const NumberField = ({ label, name, value, min, max, step = 'any', required = true, hint }: { label: string; name: string; value?: number | undefined; min: number; max: number; step?: string; required?: boolean; hint?: ReactNode }) => (
  <label className="field">
    <span>{label}</span>
    <input name={name} type="number" min={min} max={max} step={step} defaultValue={value} required={required} placeholder={required ? undefined : 'same as input'} />
    {hint && <span className="muted small">{hint}</span>}
  </label>
);

function ModelForm({ p, m, close }: { p: ProviderView; m: ModelView | null; close: () => void }) {
  const { send, busy, error } = useSend();
  const price = m?.price;
  /** Shown as blank when it is only the default. */
  const extra = (v: number | undefined) => (price && v !== price.input ? v : undefined);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = {
          ...(p.list ? {} : { upstream_id: f.get('upstream_id'), caps: Object.fromEntries(ABILITIES.map(([name]) => [name, f.get(name) === 'on'])) }),
          quality_rank: Number(f.get('quality_rank')),
          default_ttfb_ms: Number(f.get('default_ttfb_ms')),
          price: { input: Number(f.get('input')), output: Number(f.get('output')), cached: optional(f, 'cached'), cache_write: optional(f, 'cache_write') },
        };
        const done = m
          ? await send('PATCH', `/api/admin/providers/${p.id}/models/${m.id}`, { ...body, expected_revision: p.revision }, 'Model saved')
          : await send('POST', `/api/admin/providers/${p.id}/models`, { id: f.get('id'), ...body }, 'Model saved. Check it next');
        if (done) close();
      }}
    >
      <h2>{m ? `Edit ${m.id}` : 'Add a model'}</h2>
      {!p.list && (
        <>
      <div className="fields">
        {!m && (
          <label className="field">
            <span>Our name</span>
            <input name="id" required pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" maxLength={100} placeholder="e.g. acme-small" />
          </label>
        )}
        <label className="field">
          <span>Name at the provider</span>
          <input name="upstream_id" required maxLength={200} defaultValue={m?.upstream_id} placeholder="e.g. acme/small-v2" />
        </label>
      </div>
      {!m && <p className="muted small">Callers and traces use our name. It cannot be changed or used again later.</p>}
      <fieldset>
        <legend>Abilities</legend>
        <div className="stack" style={{ gap: 6 }}>
          {ABILITIES.map(([name, label, usual]) => (
            <label className="check" key={name}>
              <input type="checkbox" name={name} defaultChecked={m ? Boolean(m.caps[name]) : usual} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>
        </>
      )}
      <div className="fields">
        <NumberField label="Quality, 1 to 100" name="quality_rank" min={1} max={100} step="1" value={m?.quality_rank ?? 30} />
        <NumberField label="Expected first byte (ms)" name="default_ttfb_ms" min={1} max={60000} step="1" value={m?.default_ttfb_ms ?? 500} />
      </div>
      <p className="muted small">Your own estimates. For comparison: gpt-6-luna has 40, claude-sonnet-5-6 has 90. The speed only counts until there are measured times.</p>
      <div className="fields">
        <NumberField label="Input" name="input" min={0} max={10000} value={price?.input} />
        <NumberField label="Output" name="output" min={0} max={10000} value={price?.output} />
        <NumberField label="Cached input" name="cached" min={0} max={10000} value={extra(price?.cached)} required={false} />
        <NumberField label="Cache write" name="cache_write" min={0} max={10000} value={extra(price?.cacheWrite)} required={false} />
      </div>
      <p className="muted small">Prices in USD per million tokens. A new price counts from now on, earlier requests keep the old one.</p>
      {m?.enabled && !p.list && <p className="note">Another name at the provider, or other abilities, switch this model off until it is checked again.</p>}
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {m ? 'Save model' : 'Save, switched off'}
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
