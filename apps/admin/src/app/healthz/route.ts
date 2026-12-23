/** Liveness only: a database outage must not make the orchestrator restart this process. */
export const GET = () => Response.json({ ok: true });
