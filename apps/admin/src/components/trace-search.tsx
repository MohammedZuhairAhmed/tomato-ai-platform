'use client';
import { useRouter } from 'next/navigation';

/** Takes the id a caller has: x-request-id, error.trace_id, or the provider's own request id. */
export function TraceSearch() {
  const router = useRouter();
  return (
    <form
      className="row"
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        const id = String(new FormData(e.currentTarget).get('id')).trim();
        if (id) router.push(`/traces/${encodeURIComponent(id)}`);
      }}
    >
      <input name="id" className="mono" aria-label="Trace, request or provider id" placeholder="Trace, request or provider id" style={{ width: 240 }} />
      <button type="submit">Open</button>
    </form>
  );
}
