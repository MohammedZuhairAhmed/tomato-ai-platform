'use client';

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="stack" role="alert">
      <h1>This page could not be loaded</h1>
      <p className="muted">The database may be unreachable. Nothing was changed.</p>
      <div>
        <button type="button" onClick={reset}>
          Try again
        </button>
      </div>
    </div>
  );
}
