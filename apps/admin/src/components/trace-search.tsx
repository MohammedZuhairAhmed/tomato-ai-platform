'use client';
import { useRouter } from 'next/navigation';

/** The id from the x-tomato-trace-id header opens its trace directly. */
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
      <input name="id" className="mono" aria-label="Trace id" placeholder="Trace id" style={{ width: 240 }} />
      <button type="submit">Open</button>
    </form>
  );
}
