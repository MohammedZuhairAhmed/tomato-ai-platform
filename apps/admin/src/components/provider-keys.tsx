'use client';
import { useState } from 'react';
import type { KeyView, ProviderView } from '@/lib/providers.ts';
import { useSend } from './client.ts';
import { Badge, Card, Empty } from './ui.tsx';
import { ConfirmAction, Dialog, FormError, LocalTime } from './widgets.tsx';

/** The keys of one provider, in the order in which they are tried. */
export function KeyPool({ provider, admin, ready }: { provider: ProviderView; admin: boolean; ready: boolean }) {
  const { send, busy, error } = useSend();
  const own = provider.keys.flatMap((k) => (k.id ? [k.id] : []));
  const move = (id: string, by: number) => {
    const ids = [...own];
    const i = ids.indexOf(id);
    ids.splice(i + by, 0, ...ids.splice(i, 1));
    void send('PUT', `/api/admin/providers/${provider.id}/keys`, { ids, expected_revision: provider.revision }, 'Order saved');
  };
  return (
    <Card title="Keys" flush actions={ready && <AddKey provider={provider} disabled={!admin} />}>
      {!ready && (
        <p className="note warn" style={{ margin: 14 }}>
          Key storage is not set up on this server. Keys from the server's settings still work.
        </p>
      )}
      {error && (
        <div style={{ margin: 14 }}>
          <FormError error={error} />
        </div>
      )}
      {provider.keys.length === 0 ? (
        <Empty>No key yet. Without one, this provider is never used.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Key</th>
                <th>Organisation</th>
                <th>State</th>
                <th>Added</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {provider.keys.map((k) => (
                <tr key={k.label}>
                  <th scope="row">
                    {k.name || <span className="muted">from the server's settings</span>}
                    <div className="muted small mono">{k.label}</div>
                  </th>
                  <td>{k.org}</td>
                  <td>
                    <KeyState k={k} />
                  </td>
                  <td className="nw">
                    {k.added_at && <LocalTime at={k.added_at} />}
                    <div className="muted small">{k.added_by}</div>
                  </td>
                  <td>
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      {k.id ? <OwnKey provider={provider} k={k} id={k.id} own={own} admin={admin} busy={busy} move={move} /> : k.state === 'off' && <EnvKeyOn provider={provider.id} label={k.label} admin={admin} />}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small" style={{ padding: 14 }}>
        The first usable key is taken, the others are spares. Keys of the same organisation share one limit, so a second one adds safety and not speed.
      </p>
    </Card>
  );
}

function KeyState({ k }: { k: KeyView }) {
  if (k.state === 'in_use') return <Badge tone="good" icon="●">In use</Badge>;
  if (k.state === 'spare') return <Badge>Spare</Badge>;
  if (k.state === 'paused') return <Badge tone="warn" icon="‖">Paused by an admin</Badge>;
  return (
    <>
      <Badge tone={k.state === 'off' ? 'bad' : 'warn'} icon={k.state === 'off' ? '✕' : '‖'}>
        {k.state === 'off' ? 'Switched off' : 'Paused'}
      </Badge>
      <div className="muted small wrap">
        {k.reason}
        {k.until && (
          <>
            {' '}
            until <LocalTime at={k.until} style="time" />
          </>
        )}
      </div>
    </>
  );
}

function OwnKey({ provider, k, id, own, admin, busy, move }: { provider: ProviderView; k: KeyView; id: string; own: string[]; admin: boolean; busy: boolean; move: (id: string, by: number) => void }) {
  const { send, busy: saving } = useSend();
  const off = !admin || busy || saving;
  const path = `/api/admin/providers/${provider.id}/keys/${id}`;
  const usable = k.state === 'in_use' || k.state === 'spare';
  return (
    <>
      <button type="button" aria-label={`Move ${k.name} up`} disabled={off || own[0] === id} onClick={() => move(id, -1)}>
        ↑
      </button>
      <button type="button" aria-label={`Move ${k.name} down`} disabled={off || own.at(-1) === id} onClick={() => move(id, 1)}>
        ↓
      </button>
      <button type="button" disabled={off} onClick={() => void send('PATCH', path, { enabled: !usable }, usable ? 'Key paused' : 'Key switched on')}>
        {usable ? 'Pause' : 'Switch on'}
      </button>
      <ConfirmAction
        label="Remove"
        title={`Remove the key ${k.name}?`}
        text="Gateways stop using it in about a second and its stored text is deleted. This cannot be undone. Requests that are running finish with it."
        confirm="Remove key"
        method="DELETE"
        path={path}
        tone="danger"
        done="Key removed"
        disabled={!admin}
      />
    </>
  );
}

/** Not a key of the admin app, but somebody has to be able to say "try it again". */
const EnvKeyOn = ({ provider, label, admin }: { provider: string; label: string; admin: boolean }) => (
  <ConfirmAction
    label="Switch on"
    title={`Use key ${label} again?`}
    text="Gateways will try this key on the next request. If the provider still rejects it, it is taken out again."
    confirm="Switch on"
    path={`/api/admin/provider-keys/${encodeURIComponent(provider)}/${encodeURIComponent(label)}/enable`}
    done="Key switched on"
    disabled={!admin}
  />
);

const AddKey = ({ provider, disabled }: { provider: ProviderView; disabled: boolean }) => (
  <Dialog label="Add key" title={`Add a key for ${provider.name}`} tone="primary" disabled={disabled}>
    {(close) => <AddKeyForm provider={provider} close={close} />}
  </Dialog>
);

function AddKeyForm({ provider, close }: { provider: ProviderView; close: () => void }) {
  const { send, busy, error } = useSend();
  const [key, setKey] = useState('');
  return (
    <form
      autoComplete="off"
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const body = { name: f.get('name'), org: f.get('org'), key, paused: f.get('paused') === 'on' };
        // Out of the page as soon as it is on its way, whatever the answer is.
        setKey('');
        if (await send('POST', `/api/admin/providers/${provider.id}/keys`, body, 'Key saved')) close();
      }}
    >
      <h2>Add a key for {provider.name}</h2>
      <p className="muted">It is stored locked. Only the gateways can open it, and nobody can read it here again.</p>
      <label className="field">
        <span>Key</span>
        <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} required maxLength={500} spellCheck={false} />
      </label>
      <div className="fields">
        <label className="field">
          <span>Name</span>
          <input name="name" required maxLength={60} placeholder="e.g. main account" />
        </label>
        <label className="field">
          <span>Organisation</span>
          <input name="org" required maxLength={60} defaultValue="default" />
        </label>
      </div>
      <p className="muted small">Keys of the same organisation share one limit and one bill, so they are paused together.</p>
      <label className="check">
        <input type="checkbox" name="paused" />
        <span>Save it paused</span>
      </label>
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || !key}>
          Save key
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
