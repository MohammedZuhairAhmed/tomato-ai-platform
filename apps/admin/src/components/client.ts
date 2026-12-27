'use client';
import { useRouter } from 'next/navigation';
import { useCallback, useState } from 'react';

export const toast = (message: string): void => {
  window.dispatchEvent(new CustomEvent('toast', { detail: message }));
};

/** What the API says about a refused change, beside its message. */
export interface Problem {
  message?: string;
  code?: string;
  param?: string | null;
  issues?: { path: string; message: string }[];
  pii?: string[];
}

type Method = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Sends one change to the admin API. On success it shows `done`, reloads the page's server data and
 * returns the answer; on failure it returns null and `error` holds the message to show.
 */
export function useSend() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);

  const send = useCallback(
    async <T = { ok: true }>(method: Method, path: string, body: unknown, done?: string): Promise<T | null> => {
      setBusy(true);
      setError(null);
      setProblem(null);
      try {
        const res = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
        const data = (await res.json().catch(() => null)) as (T & { error?: Problem }) | null;
        if (!res.ok || !data) {
          if (data?.error?.code === 'not_signed_in') window.location.assign('/login');
          setProblem(data?.error ?? null);
          setError(data?.error?.message ?? `The server answered with status ${res.status}`);
          return null;
        }
        if (done) toast(done);
        router.refresh();
        return data;
      } catch {
        setError('Could not reach the server. Check the connection and try again');
        return null;
      } finally {
        setBusy(false);
      }
    },
    [router],
  );
  return { send, busy, error, problem, clearError: () => setError(null) };
}
