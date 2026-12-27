# Refund agent

Reference app of the platform: a [Mastra](https://mastra.ai) agent that handles refund requests. Every
model call goes through the gateway with the `refund-agent` team key. All orders and customers are
synthetic.

- **Prompt**: `refund-resolution` from the prompt registry. The app sends `prompt_id` and the variables
  and has no system prompt of its own, so promoting a version changes the agent without a deploy.
- **Pinning**: the first model call asks for the live version. The version in `x-tomato-prompt-version`
  is used (`refund-resolution@N`) for the rest of the conversation. When that version is revoked (409),
  the chat says so and starts again on the live version.
- **Traces**: all model calls of a turn share one trace id (`traceparent`). The turn (`agent.turn`) and
  each tool call are sent as OTLP spans to `POST /v1/traces` of the gateway.
- **Retries**: the gateway retries and falls back. The app itself only asks again, up to three times with a second
  between, when a gateway refuses with 503 `overloaded`: no model was called then, so nothing is paid twice.

## Tools

| Tool | What it does |
|---|---|
| `get_order(order_id)` | Item, amount, status, dates, customer |
| `check_refund_eligibility(order_id)` | `eligible`, `not_eligible` or `escalate`, with the reason |
| `issue_refund(order_id, amount, reason)` | Checks the rules and the amount again, then refunds. At most once per order: a unique index in Postgres guarantees it |
| `escalate_to_human(order_id, note)` | Opens a case for a person |

The rules are one pure function in `src/policy.ts`. The eval runner uses the same function.

## API

`POST /api/chat` with `{"message": "...", "conversation_id": "..."}`. Leave `conversation_id` out to
start a chat. A message can have up to 2,000 characters.

The answer is a stream of server-sent events, one JSON object per `data:` line:

| `type` | Fields |
|---|---|
| `start` | `conversation_id` |
| `delta` | `text`: the next piece of the answer |
| `tool` | `name`, `outcome` (for example `eligible`, `refunded`, `refused`) |
| `restart` | `conversation_id` (a new one), `message`: the prompt version was revoked |
| `done` | `provider`, `prompt_version`, `fallback`, `trace_id`, `trace_url` |
| `error` | `code`, `message`, `retry_after_s`: the gateway answered 429, 503 or another error |

Refused before the stream starts, as `{"error": {"code", "message", "retry_after_s"}}`: 400 (invalid
message), 409 (the last answer is still running), 429 (more than 12 messages a minute or 150 a day from
one address), 503 (busy).

`GET /` is the chat page, `GET /healthz` the health check. Conversations live in memory: at most 500,
for 30 minutes after the last message.

## Demo data

`pnpm db:seed` creates 40 orders with dates relative to the current time. The seed and this app (at
start-up and every hour) move the dates of orders that nobody has refunded, so "delivered 2 days ago"
stays true. A refund by a visitor is taken back after a day, so that there is always an order to try. The
sample prompts on the page are picked from the orders as they are now, each with the right answer below it.

## Settings

`REFUND_AGENT_API_KEY` (required), `GATEWAY_URL`, `DATABASE_URL`, `ADMIN_PUBLIC_URL` or `ADMIN_URL` (for
trace links), `REFUND_AGENT_PORT` (3001), `REFUND_WINDOW_DAYS` (7), `REFUND_ESCALATION_THRESHOLD_INR`
(5000). The last two go to both the prompt and the tools.
