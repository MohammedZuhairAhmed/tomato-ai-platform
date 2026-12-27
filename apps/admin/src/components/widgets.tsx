'use client';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useSend } from './client.ts';

const noSubscribe = () => () => {};
/** False in the server's HTML and the first client render, true afterwards. */
export const useMounted = (): boolean => useSyncExternalStore(noSubscribe, () => true, () => false);

/** The viewer's own time zone. The server does not know it, so its HTML shows UTC for an instant. */
export function LocalTime({ at, style = 'full' }: { at: string | number; style?: 'full' | 'time' }) {
  const mounted = useMounted();
  const d = new Date(at);
  const local = d.toLocaleString(undefined, style === 'time' ? { timeStyle: 'medium' } : { dateStyle: 'medium', timeStyle: 'medium' });
  return <time dateTime={d.toISOString()}>{mounted ? local : `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`}</time>;
}

const LINKS = [
  ['/', 'Dashboard'],
  ['/teams', 'Teams'],
  ['/policies', 'Policies'],
  ['/providers', 'Providers'],
  ['/prompts', 'Prompts'],
  ['/evals', 'Evals'],
  ['/traces', 'Traces'],
  ['/audit', 'Audit log'],
] as const;

export function Nav() {
  const path = usePathname();
  return (
    <nav className="nav" aria-label="Main">
      {LINKS.map(([href, label]) => (
        <Link key={href} href={href} aria-current={(href === '/' ? path === '/' : path.startsWith(href)) ? 'page' : undefined}>
          {label}
        </Link>
      ))}
    </nav>
  );
}

export function SignOut() {
  const { send, busy } = useSend();
  return (
    <button type="button" disabled={busy} onClick={async () => (await send('POST', '/api/admin/logout', {})) && window.location.assign('/login')}>
      Sign out
    </button>
  );
}

export function Toaster() {
  const [message, setMessage] = useState('');
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const show = (e: Event) => {
      setMessage((e as CustomEvent<string>).detail);
      clearTimeout(timer);
      timer = setTimeout(() => setMessage(''), 4000);
    };
    window.addEventListener('toast', show);
    return () => {
      window.removeEventListener('toast', show);
      clearTimeout(timer);
    };
  }, []);
  return <div role="status">{message && <div className="toast">{message}</div>}</div>;
}

/** Reloads the page's server data while the tab is visible. */
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  const [on, setOn] = useState(true);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => document.visibilityState === 'visible' && router.refresh(), seconds * 1000);
    return () => clearInterval(timer);
  }, [on, seconds, router]);
  return (
    <label className="check small muted">
      <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> Refresh every {seconds} s
    </label>
  );
}

/** A select that puts its choice in the page's address, so a filtered view can be shared. */
export function QuerySelect({ name, label, value, options }: { name: string; label: string; value: string; options: { value: string; label: string }[] }) {
  const router = useRouter();
  const path = usePathname();
  return (
    <select
      aria-label={label}
      style={{ width: 'auto' }}
      value={value}
      onChange={(e) => {
        const q = new URLSearchParams(window.location.search);
        if (e.target.value) q.set(name, e.target.value);
        else q.delete(name);
        q.delete('page');
        router.push(`${path}?${q}`);
      }}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** The browser's own modal: it traps focus, closes on Escape and returns focus to the button. */
export function Dialog({
  label, title, tone, disabled, children,
}: {
  label: ReactNode;
  title: string;
  tone?: 'primary' | 'danger' | 'link' | undefined;
  disabled?: boolean | undefined;
  children: (close: () => void) => ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) ref.current?.showModal();
  }, [open]);
  return (
    <>
      <button type="button" className={tone ?? ''} disabled={disabled} onClick={() => setOpen(true)}>
        {label}
      </button>
      {/* Its content is mounted only while open, so every opening starts from a clean form. */}
      {open && (
        <dialog ref={ref} aria-label={title} onClose={() => setOpen(false)}>
          {children(() => ref.current?.close())}
        </dialog>
      )}
    </>
  );
}

export const FormError = ({ error }: { error: string | null }) =>
  error ? (
    <p className="note bad" role="alert">
      {error}
    </p>
  ) : null;

/** A button for one risky step: it says what will happen, can ask for a reason, then does it. */
export function ConfirmAction({
  label, title, text, confirm, method = 'POST', path, body, reason, tone, done, next, disabled,
}: {
  label: string;
  title: string;
  text: string;
  confirm: string;
  method?: 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: Record<string, unknown>;
  reason?: 'optional' | 'required';
  tone?: 'danger' | 'primary' | 'link';
  done: string;
  /** Where to go afterwards, when this page is about the thing that was deleted. */
  next?: string;
  disabled?: boolean;
}) {
  return (
    <Dialog label={label} title={title} tone={tone} disabled={disabled}>
      {(close) => <ConfirmForm {...{ title, text, confirm, method, path, body, reason, tone, done, next, close }} />}
    </Dialog>
  );
}

function ConfirmForm(p: {
  title: string;
  text: string;
  confirm: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body: Record<string, unknown> | undefined;
  reason: 'optional' | 'required' | undefined;
  tone: string | undefined;
  done: string;
  next: string | undefined;
  close: () => void;
}) {
  const { send, busy, error } = useSend();
  const router = useRouter();
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const reason = String(new FormData(e.currentTarget).get('reason') ?? '');
        if (await send(p.method, p.path, { ...p.body, ...(p.reason && { reason }) }, p.done)) {
          p.close();
          if (p.next) router.push(p.next);
        }
      }}
    >
      <h2>{p.title}</h2>
      <p>{p.text}</p>
      {p.reason && <ReasonField required={p.reason === 'required'} />}
      <FormError error={error} />
      <div className="row">
        <button type="submit" className={p.tone === 'danger' ? 'danger' : 'primary'} disabled={busy}>
          {p.confirm}
        </button>
        <button type="button" onClick={p.close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export const ReasonField = ({ required }: { required: boolean }) => (
  <label className="field">
    <span>Reason{required ? '' : ' (optional)'}</span>
    <input name="reason" required={required} maxLength={500} />
    <span className="muted small">Kept in the audit log.</span>
  </label>
);

/**
 * A field for a whole number. While somebody types, the text is theirs: an emptied field stays empty instead of
 * turning into a 0 that the next digits are put behind. A click selects the old number, so typing replaces it.
 */
export function WholeNumber({ value, min, max, onStart, onChange }: { value: number; min: number; max: number; onStart?: () => void; onChange: (n: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={1}
      required
      value={text ?? String(value)}
      onFocus={(e) => {
        setText(String(value));
        e.target.select();
        onStart?.();
      }}
      onBlur={() => setText(null)}
      onChange={(e) => {
        setText(e.target.value.replace(/^0+(?=\d)/, ''));
        onChange(Number(e.target.value));
      }}
    />
  );
}
