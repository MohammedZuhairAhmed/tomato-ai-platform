'use client';
import { useState } from 'react';
import { useSend } from './client.ts';
import type { PolicyOption } from '@/lib/policies.ts';
import { KeyOnce } from './key-once.tsx';
import { PolicySelect } from './team-forms.tsx';
import { Dialog, FormError } from './widgets.tsx';

export function CreateTeam({ disabled, policies }: { disabled: boolean; policies: PolicyOption[] }) {
  return (
    <Dialog label="New team" title="New team" tone="primary" disabled={disabled}>
      {(close) => <CreateTeamForm close={close} policies={policies} />}
    </Dialog>
  );
}

function CreateTeamForm({ close, policies }: { close: () => void; policies: PolicyOption[] }) {
  const { send, busy, error } = useSend();
  const [apiKey, setApiKey] = useState<string | null>(null);
  if (apiKey) return <KeyOnce apiKey={apiKey} close={close} />;
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const monthly = String(f.get('monthly'));
        const made = await send<{ api_key: string }>(
          'POST',
          '/api/admin/teams',
          {
            name: f.get('name'),
            routing: { default: f.get('policy'), routes: {} },
            rpm: Number(f.get('rpm')),
            budgets: monthly === '' ? [] : [{ period: 'monthly', limit_inr: Number(monthly), limit_tokens: null }],
          },
          'Team created',
        );
        if (made) setApiKey(made.api_key);
      }}
    >
      <h2>New team</h2>
      <label className="field">
        <span>Name</span>
        <input name="name" required maxLength={60} />
      </label>
      <div className="fields">
        <label className="field">
          <span>Routing policy</span>
          <PolicySelect name="policy" defaultValue="cheapest" custom={policies} />
        </label>
        <label className="field">
          <span>Requests per minute</span>
          <input name="rpm" type="number" min={0} max={100000} defaultValue={60} required />
        </label>
        <label className="field">
          <span>Monthly budget ₹</span>
          <input name="monthly" type="number" min={0} step="0.01" placeholder="no limit" />
        </label>
      </div>
      <FormError error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Create team
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
