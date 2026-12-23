export default function Loading() {
  return (
    <div className="stack" role="status">
      <span className="muted">Loading…</span>
      <div className="skeleton" />
      <div className="skeleton" />
    </div>
  );
}
