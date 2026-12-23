'use client';
import { BUILTIN_LABELS, MAX_CUSTOM_DETECTORS, type PiiConfig, PiiDetector } from '@tomato/shared/pii/detectors';
import { RedactionSession } from '@tomato/shared/pii/redactor';
import { useDeferredValue, useMemo, useState } from 'react';
import type { TeamDetail } from '@/lib/data.ts';
import { PatchForm } from './team-forms.tsx';

const NAMES: Record<(typeof BUILTIN_LABELS)[number], string> = { AADHAAR: 'Aadhaar number', PAN: 'PAN', PHONE: 'Phone number', EMAIL: 'Email address' };
const SAMPLE = 'Call me on +91 98765 43210 or write to asha@example.com. PAN ABCDE1234F, Aadhaar 2345 6789 0123.';

type Item<T> = T & { id: number };
const withIds = <T extends object>(list: T[]): Item<T>[] => list.map((x, id) => ({ ...x, id }));
const nextId = (list: { id: number }[]): number => Math.max(-1, ...list.map((x) => x.id)) + 1;

export function PiiForm({ team, role }: { team: TeamDetail['team']; role: string }) {
  const [custom, setCustom] = useState(() => withIds(team.pii.custom));
  const [allow, setAllow] = useState(() => withIds(team.pii.allow));
  const [disabled, setDisabled] = useState<string[]>(team.pii.disabled);
  const [reason, setReason] = useState('');
  const [sample, setSample] = useState(SAMPLE);

  const newlyOff = disabled.some((d) => !(team.pii.disabled as string[]).includes(d));
  const config: PiiConfig = useMemo(
    () => ({
      custom: custom.map(({ label, pattern }) => ({ label, pattern })),
      allow: allow.map(({ type, value }) => ({ type, value })),
      disabled,
    }),
    [custom, allow, disabled],
  );

  return (
    <PatchForm
      team={team}
      title="Personal data (PII)"
      role={role}
      allowed={role !== 'viewer'}
      build={() => ({ pii: config, ...(reason.trim() && { reason }) })}
    >
      <fieldset disabled={role !== 'admin'}>
        <legend>Built-in detectors</legend>
        <div className="row" style={{ gap: '8px 16px' }}>
          {BUILTIN_LABELS.map((label) => (
            <label className="check" key={label}>
              <input
                type="checkbox"
                checked={!disabled.includes(label)}
                onChange={(e) => setDisabled(e.target.checked ? disabled.filter((d) => d !== label) : [...disabled, label])}
              />
              <span>{NAMES[label]}</span>
            </label>
          ))}
        </div>
        {role !== 'admin' && <p className="muted small">Only an admin can switch these off.</p>}
        {newlyOff && (
          <label className="field">
            <span>Reason for switching a detector off</span>
            <input value={reason} required maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </label>
        )}
      </fieldset>

      <div className="field">
        <span>Custom detectors</span>
        {custom.map((c) => (
          <div className="line" key={c.id}>
            <input
              className="mono"
              aria-label="Detector label"
              placeholder="EMPLOYEE_ID"
              pattern="[A-Z][A-Z0-9_]{1,30}"
              title="Capital letters, digits and underscore, starting with a letter"
              required
              value={c.label}
              onChange={(e) => setCustom(custom.map((x) => (x.id === c.id ? { ...x, label: e.target.value.toUpperCase() } : x)))}
            />
            <input
              className="mono"
              aria-label="Detector pattern"
              placeholder="EMP-\d{5}"
              maxLength={200}
              required
              value={c.pattern}
              onChange={(e) => setCustom(custom.map((x) => (x.id === c.id ? { ...x, pattern: e.target.value } : x)))}
            />
            <button type="button" onClick={() => setCustom(custom.filter((x) => x.id !== c.id))}>
              Remove
            </button>
          </div>
        ))}
        <div>
          <button type="button" disabled={custom.length >= MAX_CUSTOM_DETECTORS} onClick={() => setCustom([...custom, { id: nextId(custom), label: '', pattern: '' }])}>
            Add detector
          </button>
        </div>
      </div>

      <div className="field">
        <span>Allow-list: never redact these</span>
        {allow.map((a) => (
          <div className="line" key={a.id}>
            <select
              aria-label="Allow-list entry type"
              value={a.type}
              onChange={(e) => setAllow(allow.map((x) => (x.id === a.id ? { ...x, type: e.target.value as 'exact' | 'pattern' } : x)))}
            >
              <option value="exact">Exact text</option>
              <option value="pattern">Pattern</option>
            </select>
            <input
              className="mono"
              aria-label="Allowed value"
              placeholder="support@example.com"
              maxLength={200}
              required
              value={a.value}
              onChange={(e) => setAllow(allow.map((x) => (x.id === a.id ? { ...x, value: e.target.value } : x)))}
            />
            <button type="button" onClick={() => setAllow(allow.filter((x) => x.id !== a.id))}>
              Remove
            </button>
          </div>
        ))}
        <div>
          <button type="button" disabled={allow.length >= 10} onClick={() => setAllow([...allow, { id: nextId(allow), type: 'exact', value: '' }])}>
            Add entry
          </button>
        </div>
      </div>

      <label className="field">
        <span>Try it</span>
        <textarea rows={3} value={sample} onChange={(e) => setSample(e.target.value)} />
        <span className="muted small">Uses the settings above, saved or not. This text stays in your browser.</span>
      </label>
      <Preview config={config} text={sample} />
    </PatchForm>
  );
}

/** Runs the gateway's own redaction code, so the preview cannot disagree with it. */
function Preview({ config, text }: { config: PiiConfig; text: string }) {
  const settings = useDeferredValue(config);
  const result = useMemo(() => {
    try {
      const session = new RedactionSession(new PiiDetector({
        ...settings,
        // Rows that are still being typed must not break the preview.
        custom: settings.custom.filter((c) => c.label && c.pattern),
        allow: settings.allow.filter((a) => a.value),
      }));
      return { text: session.redact(text), counts: session.counts };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [settings, text]);
  if (result.error !== undefined) return <p className="note bad">A pattern is not valid: {result.error}</p>;
  const counts = Object.entries(result.counts);
  return (
    <div className="field" aria-live="polite">
      <span>What the provider and the logs see</span>
      <pre className="note">{result.text || ' '}</pre>
      <span className="muted small">{counts.length ? counts.map(([label, n]) => `${label}: ${n}`).join(' · ') : 'Nothing was redacted.'}</span>
    </div>
  );
}
