'use client';
import { useSend } from './client.ts';
import { Dialog, FormError } from './widgets.tsx';

/** Starts a drill: every gateway treats this provider as down until the time is over. */
export function FaultButton({ provider, disabled }: { provider: string; disabled: boolean }) {
  return (
    <Dialog label="Simulate outage" title={`Simulate an outage of ${provider}`} disabled={disabled}>
      {(close) => <FaultForm provider={provider} close={close} />}
    </Dialog>
  );
}

function FaultForm({ provider, close }: { provider: string; close: () => void }) {
  const { send, busy, error } = useSend();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const seconds = Number(new FormData(e.currentTarget).get('seconds'));
        if (await send('POST', '/api/admin/faults', { provider, seconds }, `${provider} is failing for ${seconds} s`)) close();
      }}
    >
      <h2>Simulate an outage of {provider}</h2>
      <p>Every call to {provider} fails on purpose, for all teams, so real traffic falls back to the other provider and the breaker opens.</p>
      <label className="field">
        <span>Seconds (at most 300)</span>
        <input name="seconds" type="number" min={1} max={300} defaultValue={60} required />
      </label>
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="danger" disabled={busy}>
          Start outage
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
