/** Says the same for a missing trace and for another team's trace, so it reveals nothing. */
export default function NotFound() {
  return (
    <main className="login">
      <div className="stack">
        <h1>No public trace here</h1>
        <p className="muted">If you just sent the message, its trace can take a second or two to arrive. Reload this page.</p>
      </div>
    </main>
  );
}
