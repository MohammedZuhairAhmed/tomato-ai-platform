'use client';
import { useState } from 'react';

/** The only time a raw API key is on screen. Closing the dialog drops it from memory. */
export function KeyOnce({ apiKey, close }: { apiKey: string; close: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="stack">
      <h2>Copy the API key now</h2>
      <p className="note warn">It is shown this once. Only a hash is stored, so nobody can read it again.</p>
      <input className="mono" readOnly value={apiKey} aria-label="New API key" onFocus={(e) => e.currentTarget.select()} />
      <div className="row">
        <button
          type="button"
          className="primary"
          onClick={() =>
            navigator.clipboard
              .writeText(apiKey)
              .then(() => setCopied(true))
              .catch(() => setCopied(false))
          }
        >
          {copied ? 'Copied' : 'Copy key'}
        </button>
        <button type="button" onClick={close}>
          I have saved it
        </button>
      </div>
    </div>
  );
}
