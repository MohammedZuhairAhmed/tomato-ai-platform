'use client';
import type { PackResult } from '@tomato/db';
import { useState } from 'react';
import type { PackView } from '@/lib/packs.ts';
import { type Problem, useSend } from './client.ts';
import { Badge } from './ui.tsx';
import { Dialog, FormError, ReasonField } from './widgets.tsx';

type Case = PackView['cases'][number];

const Issues = ({ problem, error }: { problem: Problem | null; error: string | null }) =>
  problem?.issues && problem.issues.length > 1 ? (
    <div className="note bad" role="alert">
      <b>{problem.issues.length} things to fix. Nothing was stored.</b>
      <ul className="scores">
        {problem.issues.slice(0, 20).map((i) => (
          <li key={`${i.path} ${i.message}`}>
            <code>{i.path || 'file'}</code>: {i.message}
          </li>
        ))}
      </ul>
    </div>
  ) : (
    <FormError error={error} />
  );

/** Shown only after the detectors found something. */
const MadeUp = ({ pii }: { pii: string[] | undefined }) =>
  pii && pii.length > 0 ? (
    <label className="check note warn">
      <input type="checkbox" name="made_up" required />
      <span>This is made-up data. It looks like personal data: {pii.join(', ')}.</span>
    </label>
  ) : null;

const LISTS = [
  ['added', 'New'], ['changed', 'Changed'], ['removed', 'Removed'], ['marked', 'Must pass now'], ['unmarked', 'No longer must pass'], ['settings', 'Settings'],
] as const;

function Changes({ r }: { r: PackResult }) {
  const rows = LISTS.filter(([k]) => r.changes[k].length > 0);
  return (
    <div className="note">
      {rows.length === 0 && 'Nothing changes.'}
      <ul className="scores">
        {rows.map(([k, label]) => (
          <li key={k}>
            <b>
              {label}
              {k !== 'settings' && ` (${r.changes[k].length})`}:
            </b>{' '}
            {r.changes[k].slice(0, 12).join(', ')}
            {r.changes[k].length > 12 && ` and ${r.changes[k].length - 12} more`}
          </li>
        ))}
        {r.warnings.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </div>
  );
}

const NeedsAdmin = ({ weaker, role }: { weaker: string[]; role: string }) => (
  <p className={`note ${role === 'admin' ? 'warn' : 'bad'}`}>
    This makes the gate of a critical prompt weaker: {weaker.join('; ')}. {role === 'admin' ? 'Say why. It is kept in the audit log.' : 'Only an admin can do that.'}
  </p>
);

export function ImportPack({ role, primary }: { role: string; primary?: boolean }) {
  return (
    <Dialog label="Import a pack" title="Import an eval pack" tone={primary ? 'primary' : undefined} disabled={role === 'viewer'}>
      {(close) => <ImportForm role={role} close={close} />}
    </Dialog>
  );
}

function ImportForm({ role, close }: { role: string; close: () => void }) {
  const { send, busy, error, problem } = useSend();
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<PackResult | null>(null);
  const refused = preview?.needs_admin === true && role !== 'admin';
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const base = { pack: text };
        if (!preview) {
          const r = await send<{ result: PackResult }>('POST', '/api/admin/packs/import', { ...base, preview: true });
          if (r) setPreview(r.result);
          return;
        }
        // The revision that was compared, so that nobody's change in between is lost.
        const body = { ...base, reason: String(f.get('reason') ?? ''), made_up_data: f.get('made_up') === 'on', expected_revision: preview.revision || null };
        if (await send('POST', '/api/admin/packs/import', body, 'Eval pack imported')) close();
      }}
    >
      <h2>Import an eval pack</h2>
      <p className="muted">One JSON file with the cases, the rule for passing and the models. It replaces the pack of the prompt that it names.</p>
      <label className="field">
        <span>File</span>
        <input
          type="file"
          accept=".json,application/json"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            setText(await file.text());
            setPreview(null);
          }}
        />
      </label>
      <label className="field">
        <span>Or paste it here</span>
        <textarea
          className="mono"
          rows={10}
          required
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setPreview(null);
          }}
        />
      </label>
      {preview && <Changes r={preview} />}
      {preview?.needs_admin && <NeedsAdmin weaker={preview.changes.weaker} role={role} />}
      {preview && <MadeUp pii={preview.pii} />}
      {preview && !refused && <ReasonField required={preview.needs_admin} />}
      <Issues problem={problem} error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || refused}>
          {preview ? 'Import' : 'Check the file'}
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------- one case ----------

const CHECKS = {
  must_match: { label: 'The answer contains', hint: 'Plain words, one per line. All must be there.' },
  must_not_match: { label: 'The answer does not contain', hint: 'Plain words, one per line.' },
  equals: { label: 'The answer is exactly', hint: 'Upper and lower case do not matter.' },
  json_fields: { label: 'JSON fields have these values', hint: 'For example {"category": "delivery"}' },
  json_schema: { label: 'JSON fits this schema', hint: 'A JSON schema' },
  tools_called: { label: 'Tools are called, in this order', hint: 'One tool name per line' },
  tools_forbidden: { label: 'Tools are never called', hint: 'One tool name per line' },
  rubric: { label: 'A second model judges it', hint: 'What a good answer has to do. One more call for each answer.' },
} as const;
type Check = keyof typeof CHECKS;
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);
const isJson = (c: Check) => c === 'json_fields' || c === 'json_schema';

/** Lines that start and end with "/" are patterns, so an edit does not turn a pattern into plain words. */
const toWords = (s: string) => lines(s).map((l) => (l.length > 2 && l.startsWith('/') && l.endsWith('/') ? { pattern: l.slice(1, -1) } : l));
const fromValue = (c: Check, v: unknown): string => {
  if (isJson(c)) return JSON.stringify(v, null, 2);
  const all = Array.isArray(v) ? v : [v];
  return all.map((x) => (typeof x === 'string' ? x : `/${(x as { pattern: string }).pattern}/`)).join('\n');
};
const toValue = (c: Check, s: string): unknown => {
  if (c === 'equals' || c === 'rubric') return s;
  if (c === 'tools_called' || c === 'tools_forbidden') return lines(s);
  return isJson(c) ? JSON.parse(s) : toWords(s);
};

interface CaseProps {
  promptId: string;
  /** The variables of the newest version, already listed in a new case. */
  variables: string[];
  revision: number | null;
  critical: boolean;
  role: string;
  hasTools: boolean;
  /** The demo agent's own cases have other checks, so they are edited as JSON. */
  generic: boolean;
}

export function CaseButton({ edit, ...p }: CaseProps & { edit?: Case }) {
  const title = edit ? `Edit ${edit.name}` : 'Add a case';
  return (
    <Dialog label={edit ? 'Edit' : 'Add case'} title={title} tone={edit ? 'link' : undefined} disabled={p.role === 'viewer'}>
      {(close) => <CaseForm {...p} edit={edit} title={title} close={close} />}
    </Dialog>
  );
}

function CaseForm({ promptId, variables, revision, critical, role, hasTools, generic, edit, title, close }: CaseProps & { edit: Case | undefined; title: string; close: () => void }) {
  const { send, busy, error, problem } = useSend();
  const [messages, setMessages] = useState<Case['messages']>(edit?.messages ?? [{ role: 'user', content: '' }]);
  const [checks, setChecks] = useState<{ key: Check; value: string }[]>(() => {
    const own = Object.entries(edit && generic ? edit.expect : {}).map(([k, v]) => ({ key: k as Check, value: fromValue(k as Check, v) }));
    return own.length ? own : [{ key: 'must_match', value: '' }];
  });
  const [local, setLocal] = useState<string | null>(null);
  const names = [...new Set([...variables, ...Object.keys(edit?.variables ?? {})])];
  const unused = (Object.keys(CHECKS) as Check[]).filter((k) => !checks.some((c) => c.key === k));
  const asJson = !generic;

  const read = (f: FormData): unknown => {
    if (asJson) return JSON.parse(String(f.get('json')));
    const results = String(f.get('tool_results') ?? '').trim();
    return {
      name: f.get('name'),
      must_pass: f.get('must_pass') === 'on',
      messages,
      variables: Object.fromEntries(names.map((n) => [n, String(f.get(`var:${n}`) ?? '')])),
      ...(edit?.tags && { tags: edit.tags }),
      ...(results && { tool_results: JSON.parse(results) }),
      expect: Object.fromEntries(checks.map((c) => [c.key, toValue(c.key, c.value)])),
    };
  };
  const { id: _id, ...plain } = edit ?? { id: '', name: 'new-case', must_pass: false, messages, variables: Object.fromEntries(variables.map((v) => [v, ''])), expect: { decision: 'eligible' } };
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        let kase: unknown;
        try {
          kase = read(f);
          setLocal(null);
        } catch (x) {
          setLocal(`This is not valid JSON: ${(x as Error).message}`);
          return;
        }
        const body = { case: kase, made_up_data: f.get('made_up') === 'on', reason: String(f.get('reason') ?? ''), expected_revision: revision };
        const path = `/api/admin/prompts/${promptId}/pack/cases`;
        if (await send(edit ? 'PUT' : 'POST', edit ? `${path}/${edit.id}` : path, body, edit ? 'Case changed' : 'Case added')) close();
      }}
    >
      <h2>{title}</h2>
      {edit && <p className="muted small">Old runs keep showing the case as it was.{critical && role !== 'admin' && ' You can switch "must pass" on. Any other change of a case needs an admin, because this prompt is critical.'}</p>}
      {asJson ? (
        <label className="field">
          <span>Case</span>
          <textarea name="json" className="mono" rows={18} required defaultValue={JSON.stringify(plain, null, 2)} />
        </label>
      ) : (
        <>
          <label className="field">
            <span>Name</span>
            <input name="name" required maxLength={80} placeholder="late-delivery" defaultValue={edit?.name} />
          </label>
          {messages.map((m, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a message has no id, and only the last one is added or removed
            <label className="field" key={i}>
              <span>{m.role === 'user' ? 'The user says' : 'The assistant answered'}</span>
              <textarea rows={2} required value={m.content} onChange={(e) => setMessages(messages.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))} />
            </label>
          ))}
          <div className="row">
            <button type="button" className="link" onClick={() => setMessages([...messages, { role: 'assistant', content: '' }, { role: 'user', content: '' }])}>
              Add an earlier turn
            </button>
            {messages.length > 2 && (
              <button type="button" className="link" onClick={() => setMessages(messages.slice(0, -2))}>
                Remove the last turn
              </button>
            )}
          </div>
          {names.length > 0 && (
            <fieldset className="fields">
              {names.map((n) => (
                <label className="field" key={n}>
                  <span className="mono">{n}</span>
                  <input name={`var:${n}`} defaultValue={edit?.variables[n] ?? ''} />
                </label>
              ))}
            </fieldset>
          )}
          {checks.map((c, i) => (
            <div className="field" key={c.key}>
              <div className="row">
                <select aria-label="Check" style={{ width: 'auto' }} value={c.key} onChange={(e) => setChecks(checks.map((x, j) => (j === i ? { key: e.target.value as Check, value: '' } : x)))}>
                  {[c.key, ...unused].map((k) => (
                    <option key={k} value={k}>
                      {CHECKS[k].label}
                    </option>
                  ))}
                </select>
                {checks.length > 1 && (
                  <button type="button" className="link" onClick={() => setChecks(checks.filter((_, j) => j !== i))}>
                    Remove
                  </button>
                )}
              </div>
              <textarea aria-label={CHECKS[c.key].label} className={isJson(c.key) ? 'mono' : ''} rows={isJson(c.key) ? 4 : 2} required value={c.value} onChange={(e) => setChecks(checks.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
              <span className="muted small">{CHECKS[c.key].hint}</span>
            </div>
          ))}
          {unused[0] && (
            <button type="button" className="link" style={{ justifySelf: 'start' }} onClick={() => setChecks([...checks, { key: unused[0] as Check, value: '' }])}>
              Add another check
            </button>
          )}
          {hasTools && (
            <details open={Boolean(edit?.tool_results?.length)}>
              <summary>What the tools return</summary>
              <textarea name="tool_results" aria-label="Tool results" className="mono" rows={5} defaultValue={edit?.tool_results ? JSON.stringify(edit.tool_results, null, 2) : ''} placeholder='[{"tool": "get_order", "when": {"order_id": "ORD-10001"}, "result": {"status": "in_transit"}}]' />
              <span className="muted small">The first entry that fits the arguments wins. The real tool is never called.</span>
            </details>
          )}
          <label className="check">
            <input name="must_pass" type="checkbox" defaultChecked={edit?.must_pass ?? false} />
            <span>Must pass: without this case no new version of a critical prompt goes live</span>
          </label>
        </>
      )}
      <MadeUp pii={problem?.pii} />
      {edit && critical && role === 'admin' && <ReasonField required={false} />}
      <Issues problem={problem} error={local ?? error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {edit ? 'Save' : 'Add case'}
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------- the rule ----------

export function PackRule({ promptId, pack, models, role }: { promptId: string; pack: PackView; models: string[]; role: string }) {
  return (
    <Dialog label="Change the rule" title="Rule for passing" disabled={role === 'viewer'}>
      {(close) => <RuleForm promptId={promptId} pack={pack} models={models} role={role} close={close} />}
    </Dialog>
  );
}

function RuleForm({ promptId, pack, models, role, close }: { promptId: string; pack: PackView; models: string[]; role: string; close: () => void }) {
  const { send, busy, error } = useSend();
  const all = [...new Set([...pack.models, ...models])];
  const percent = (x: number) => Math.round(x * 1000) / 10;
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const share = (name: string) => Math.round(Number(f.get(name)) * 10) / 1000;
        const body = {
          critical: f.get('critical') === 'on',
          auto_run: f.get('auto_run') === 'on',
          models: f.getAll('models'),
          pass: { min_accuracy: share('min_accuracy'), tolerance: share('tolerance'), ...(pack.pass.or_one_case !== undefined && { or_one_case: f.get('one_case') === 'on' }) },
          reason: String(f.get('reason') ?? ''),
          expected_revision: pack.revision,
        };
        if (await send('PATCH', `/api/admin/prompts/${promptId}/pack`, body, 'Rule saved')) close();
      }}
    >
      <h2>Rule for passing</h2>
      <label className="check">
        <input name="critical" type="checkbox" defaultChecked={pack.critical} />
        <span>The gate is on: a new version goes live only after it has passed these cases</span>
      </label>
      <div className="fields">
        <label className="field">
          <span>Lowest accuracy, %</span>
          <input name="min_accuracy" type="number" min={0} max={100} step={0.1} required defaultValue={percent(pack.pass.min_accuracy)} />
        </label>
        <label className="field">
          <span>May be worse than live by, points</span>
          <input name="tolerance" type="number" min={0} max={100} step={0.1} required defaultValue={percent(pack.pass.tolerance)} />
        </label>
      </div>
      {pack.pass.or_one_case !== undefined && (
        <label className="check">
          <input name="one_case" type="checkbox" defaultChecked={pack.pass.or_one_case} />
          <span>One case worse is always fine</span>
        </label>
      )}
      <div className="field" role="group" aria-label="Models">
        <span>Models to test, at most 4</span>
        {all.map((m) => (
          <label className="check" key={m}>
            <input type="checkbox" name="models" value={m} defaultChecked={pack.models.includes(m)} />
            <span>{m}</span>
          </label>
        ))}
      </div>
      <label className="check">
        <input name="auto_run" type="checkbox" defaultChecked={pack.auto_run} />
        <span>Start a run by itself for every new version, at most 10 a day</span>
      </label>
      {pack.critical && <p className="muted small">Stricter is free. A lower limit, one model less or the gate off needs an admin and a reason.</p>}
      <ReasonField required={false} />
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
        {pack.critical && role !== 'admin' && <Badge>editor: stricter only</Badge>}
      </div>
    </form>
  );
}
