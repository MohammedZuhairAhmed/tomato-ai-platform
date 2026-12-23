import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="login">
      <div className="stack">
        <h1>Page not found</h1>
        <Link href="/">Go to the dashboard</Link>
      </div>
    </main>
  );
}
