import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="stack">
      <h1>Not found</h1>
      <p className="muted">It may have been deleted. A new trace can take a second or two to arrive.</p>
      <Link href="/">Go to the dashboard</Link>
    </div>
  );
}
