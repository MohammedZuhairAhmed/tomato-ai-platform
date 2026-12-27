'use client';
import type { GateResult } from '@tomato/db';
import { extractVariables } from '@tomato/shared/template';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useSend } from './client.ts';
import { Dialog, FormError, ReasonField } from './widgets.tsx';

/** Shows which {{variables}} the gateway will ask for while the template is typed. */
function TemplateField({ initial = '' }: { initial?: string }) {
  const [text, setText] = useState(initial);
  const variables = extractVariables(text);
  return (
    <label className="field">
      <span>Template</span>
      <textarea name="template" className="mono" rows={12} required maxLength={50000} value={text} onChange={(e) => setText(e.target.value)} />
      <span className="muted small">{variables.length ? `Variables: ${variables.join(', ')}` : 'Write {{name}} for a variable. Callers must send exactly the variables used here.'}</span>
    </label>
  );
}

const Buttons = ({ submit, busy, disabled, close, danger }: { submit: string; busy: boolean; disabled?: boolean; close: () => void; danger?: boolean }) => (
  <div className="row">
    <button type="submit" className={danger ? 'danger' : 'primary'} disabled={busy || disabled}>
      {submit}
    </button>
    <button type="button" onClick={close}>
      Cancel
    </button>
  </div>
);

type Teams = { value: string; label: string }[];

export function CreatePrompt({ disabled, teams }: { disabled: boolean; teams: Teams }) {
  return (
    <Dialog label="New prompt" title="New prompt" tone="primary" disabled={disabled}>
      {(close) => <CreatePromptForm close={close} teams={teams} />}
    </Dialog>
  );
}

function CreatePromptForm({ close, teams }: { close: () => void; teams: Teams }) {
  const { send, busy, error } = useSend();
  const router = useRouter();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const made = await send<{ prompt: { prompt_id: string } }>(
          'POST',
          '/api/admin/prompts',
          {
            name: f.get('name'),
            description: f.get('description'),
            template: f.get('template'),
            critical: f.get('critical') === 'on',
            make_live: f.get('live') === 'on',
            team_id: f.get('team') || null,
          },
          'Prompt created',
        );
        if (made) router.push(`/prompts/${made.prompt.prompt_id}`);
      }}
    >
      <h2>New prompt</h2>
      <label className="field">
        <span>Name</span>
        <input name="name" className="mono" required pattern="[a-z0-9][a-z0-9._\-]{0,79}" title="a-z, 0-9, dot, dash and underscore" placeholder="refund-resolution" />
      </label>
      <label className="field">
        <span>Description</span>
        <input name="description" maxLength={500} />
      </label>
      <label className="field">
        <span>Team</span>
        <select name="team" defaultValue="">
          <option value="">The platform</option>
          {teams.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
      </label>
      <TemplateField />
      <label className="check">
        <input name="critical" type="checkbox" />
        <span>Critical: later versions must pass the prompt's eval pack before they can go live. You can import the pack on the next page</span>
      </label>
      <label className="check">
        <input name="live" type="checkbox" defaultChecked />
        <span>Make version 1 live now</span>
      </label>
      <FormError error={error} />
      <Buttons submit="Create prompt" busy={busy} close={close} />
    </form>
  );
}

export function AddVersion({ promptId, from, disabled }: { promptId: string; from: string; disabled: boolean }) {
  return (
    <Dialog label="Add version" title="Add a version" disabled={disabled}>
      {(close) => <AddVersionForm promptId={promptId} from={from} close={close} />}
    </Dialog>
  );
}

function AddVersionForm({ promptId, from, close }: { promptId: string; from: string; close: () => void }) {
  const { send, busy, error } = useSend();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        if (await send('POST', `/api/admin/prompts/${promptId}/versions`, { template: f.get('template'), notes: f.get('notes') }, 'Version added')) close();
      }}
    >
      <h2>Add a version</h2>
      <p className="muted">It is saved but not live. A version never changes after this.</p>
      <TemplateField initial={from} />
      <label className="field">
        <span>What changed</span>
        <input name="notes" maxLength={500} />
      </label>
      <FormError error={error} />
      <Buttons submit="Add version" busy={busy} close={close} />
    </form>
  );
}

export function EditDescription({ promptId, description, disabled }: { promptId: string; description: string; disabled: boolean }) {
  return (
    <Dialog label={description ? 'Edit' : 'Add a description'} title="Description" tone="link" disabled={disabled}>
      {(close) => <DescriptionForm promptId={promptId} description={description} close={close} />}
    </Dialog>
  );
}

function DescriptionForm({ promptId, description, close }: { promptId: string; description: string; close: () => void }) {
  const { send, busy, error } = useSend();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (await send('PATCH', `/api/admin/prompts/${promptId}`, { description: new FormData(e.currentTarget).get('description') }, 'Description saved')) close();
      }}
    >
      <h2>Description</h2>
      <label className="field">
        <span>What this prompt is for</span>
        <input name="description" maxLength={500} defaultValue={description} />
        <span className="muted small">For people who look at the list. No model sees it.</span>
      </label>
      <FormError error={error} />
      <Buttons submit="Save" busy={busy} close={close} />
    </form>
  );
}

interface PromoteProps {
  promptId: string;
  version: number;
  liveVersion: number | null;
  revision: number;
  gate: GateResult | undefined;
  role: string;
}

export function Promote(p: PromoteProps & { label?: string }) {
  return (
    <Dialog label={p.label ?? 'Promote'} title={`Make version ${p.version} live`} tone="primary" disabled={p.role === 'viewer'}>
      {(close) => <PromoteForm {...p} close={close} />}
    </Dialog>
  );
}

function PromoteForm({ promptId, version, liveVersion, revision, gate, role, close }: PromoteProps & { close: () => void }) {
  const { send, busy, error } = useSend();
  const [override, setOverride] = useState(false);
  const [revoke, setRevoke] = useState(false);
  const [mode, setMode] = useState<'block' | 'redirect'>('block');
  const blocked = gate?.required === true && !gate.passed;
  const admin = role === 'admin';
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = {
          version,
          expected_revision: revision,
          reason: f.get('reason'),
          override_gate: override,
          ...(revoke && { revoke_previous: { mode, migration_note: mode === 'redirect' ? f.get('note') : null } }),
        };
        if (await send('POST', `/api/admin/prompts/${promptId}/promote`, body, `Version ${version} is live`)) close();
      }}
    >
      <h2>Make version {version} live</h2>
      <p>
        {liveVersion === null ? 'No version is live now.' : `Version ${liveVersion} is live now.`} New requests get version {version} within about a second, with no deploy.
      </p>
      {gate?.required && (
        <p className={`note ${gate.passed ? 'good' : 'bad'}`}>
          <b>{gate.passed ? '✓ Eval gate passed.' : '✕ Eval gate not passed.'}</b> {gate.reason}.
        </p>
      )}
      {blocked &&
        (admin ? (
          <label className="check">
            <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
            <span>Override the gate. The reason below is required and is kept in the audit log.</span>
          </label>
        ) : (
          <p className="muted">Run its eval pack on this version and the live one, or ask an admin to override the gate.</p>
        ))}
      {admin && liveVersion !== null && (
        <label className="check">
          <input type="checkbox" checked={revoke} onChange={(e) => setRevoke(e.target.checked)} />
          <span>Also revoke version {liveVersion}, so nobody can keep using it</span>
        </label>
      )}
      {revoke && <RevokeFields mode={mode} setMode={setMode} />}
      <ReasonField required={override || revoke} />
      <FormError error={error} />
      <Buttons submit={revoke ? 'Promote and revoke previous' : 'Promote'} busy={busy} disabled={blocked && !override} close={close} />
    </form>
  );
}

function RevokeFields({ mode, setMode }: { mode: 'block' | 'redirect'; setMode: (m: 'block' | 'redirect') => void }) {
  return (
    <fieldset>
      <legend>What happens to callers pinned to the revoked version</legend>
      <label className="check">
        <input type="radio" name="mode" checked={mode === 'block'} onChange={() => setMode('block')} />
        <span>
          Block: they get 409 <code>prompt_version_revoked</code> and must start again on the live version
        </span>
      </label>
      <label className="check">
        <input type="radio" name="mode" checked={mode === 'redirect'} onChange={() => setMode('redirect')} />
        <span>Redirect: they get the live version, with a note about what changed</span>
      </label>
      {mode === 'redirect' && (
        <label className="field">
          <span>Migration note</span>
          <textarea name="note" rows={3} required maxLength={1000} placeholder="The refund window is now 10 days. Earlier statements about 7 days no longer apply." />
          <span className="muted small">The model reads this before the caller's latest message.</span>
        </label>
      )}
    </fieldset>
  );
}

export function Revoke({ promptId, version, disabled }: { promptId: string; version: number; disabled: boolean }) {
  return (
    <Dialog label="Revoke" title={`Revoke version ${version}`} tone="danger" disabled={disabled}>
      {(close) => <RevokeForm promptId={promptId} version={version} close={close} />}
    </Dialog>
  );
}

function RevokeForm({ promptId, version, close }: { promptId: string; version: number; close: () => void }) {
  const { send, busy, error } = useSend();
  const [mode, setMode] = useState<'block' | 'redirect'>('block');
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = { version, mode, migration_note: mode === 'redirect' ? f.get('note') : null, reason: f.get('reason') };
        if (await send('POST', `/api/admin/prompts/${promptId}/revoke`, body, `Version ${version} is revoked`)) close();
      }}
    >
      <h2>Revoke version {version}</h2>
      <RevokeFields mode={mode} setMode={setMode} />
      <ReasonField required />
      <FormError error={error} />
      <Buttons submit="Revoke" busy={busy} close={close} danger />
    </form>
  );
}
