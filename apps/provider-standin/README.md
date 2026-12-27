# Provider stand-in

A local server that speaks the wire formats of OpenAI and Anthropic, so that the gateway can be tested and
demoed without API keys and without spend. **Its answers are synthetic: it is not a language model.**
It was written from the providers' documentation, not from the gateway's adapters, so that it finds their mistakes.

```
pnpm --filter @tomato/provider-standin dev        # http://127.0.0.1:9100
USE_STANDIN=true               # in the gateway's environment
STANDIN_URL=http://127.0.0.1:9100
```

Any non-empty key works. Environment: `PORT` (9100), `HOST` (127.0.0.1; use 0.0.0.0 in a container, `/_control` has
no password), `STANDIN_TTFB_MS` (5), `STANDIN_CHUNK_MS` (1).

| Route | |
|---|---|
| `POST /openai/v1/chat/completions` | `gpt-6-luna`, `gpt-6-sol` |
| `POST /openai/v1/embeddings` | `text-embedding-3-small`, float and base64 |
| `POST /anthropic/v1/messages` | `claude-haiku-5-5`, `claude-sonnet-5-6` |
| `POST /compat/<provider id>/v1/chat/completions` | any model name; plays the providers that an admin adds, see below |
| `GET /compat/<provider id>/v1/models` | a list with one entry |
| `GET/POST/DELETE /_control` | faults, see below |
| `GET/DELETE /_requests?provider=&limit=` | the last 500 requests, oldest first, keys cut to 4 characters |
| `GET /healthz` | |

## Added providers

`/compat/<provider id>/v1` answers like a simple server with the OpenAI format, and is strict where such servers differ
from OpenAI: 400 for `reasoning_effort`, for the role `developer`, and for the wrong name of the output limit. Faults and
`/_requests` work with the provider id. Some model names have a meaning:

| Model | Plays |
|---|---|
| `no-usage` | a server that never says how many tokens it used |
| `leaks-key` | a 500 that repeats the whole key in its text |
| `redirects` | a redirect to another address |
| `mct-...` | a server that takes `max_completion_tokens`. All others take `max_tokens` |

`/compat/groq`, `/compat/mistral` and `/compat/deepseek` keep to the rules of these companies where they differ from OpenAI (`src/listed.ts`), as their own pages describe them. So the tests show that the gateway keeps to those rules, and not that the pages are right.

## How the fake models answer

Same input, same answer. Only ids and timestamps change.

- **Tokens:** `ceil(characters / 4)` over all text the model reads (messages, tool definitions, schema) or writes
  (text, tool names, arguments). One streamed piece is 4 characters. Hidden reasoning adds a fixed number of output
  tokens per effort level: none 0, low 16, medium 64, high 256, xhigh 512, max 1024. It is paid first, so a small
  limit can leave no text.
- **Reasoning:** OpenAI defaults to `medium`. Sonnet always starts with a thinking block. Haiku thinks from effort
  `high` on, or at `medium` when the question is over 200 characters, never on a forced tool call.
- **Prompt cache:** OpenAI caches prefixes of 1024 tokens or more by itself. Claude caches from 512 tokens, only up to a
  `cache_control` mark, and `input_tokens` leaves the cached part out.
- **Chat:** one sentence that repeats the key words of the last user message plus a fixed tip per topic.
  "Write 500 words about ..." gives a long answer. Phone numbers, emails, Aadhaar and PAN like values are never
  repeated, placeholders like `[PHONE_1]` are.
- **JSON schema:** the smallest value that fits the schema (required fields only). Enums take the value the message is about.
  `[[bad-json-once]]` breaks the JSON until a later message complains about validation, `[[bad-json-always]]` always.
  On Sonnet a broken answer has the stop reason `schema_enforcement_failed`, on Haiku and OpenAI it looks normal.
- **Sorting messages**, when the system prompt names `"category"` and `"urgency"`: careful answers when the prompt also
  lists the values (`category is one of:`), and the answers of a hasty first draft without the list (`src/triage.ts`).
- **Refund agent**, when all four refund tools are offered: finds `ORD-xxxxx` (or asks for it), calls `get_order`,
  then `check_refund_eligibility`, then follows the tool results: refund the amount on record, refuse with the reason, or
  hand over to a person. Even order numbers ask for the first two at once (unless parallel calls are off).
  - With the sentence *"Always call check_refund_eligibility before issue_refund"* in the system prompt it always
    checks first. **Without it, it skips the check when the order is delivered.** This is what makes prompt versions differ in evals.
  - A threshold in the prompt ("above INR 5000 ... a person", "escalate ... over ₹2,000") is obeyed.
  - "Reply in Hindi" switches the final texts to Hindi.
- **Other tools:** calls the first tool whose name words are in the message and fills its required arguments from it, then
  answers from the result. Forced and forbidden choices are obeyed.
- **Judge**, when the system prompt contains "You are grading": compares the part labelled Expected / Reference / Rubric
  with the part labelled Answer / Output / Response. 30% shared key words = pass. Returns `{pass, score, reason}` or
  fills the given schema.
- **Embeddings:** hashed bag of words after dropping filler words and endings. Same content words = same vector, other
  words = close to 0. It knows no synonyms, so it says nothing about real semantic quality or thresholds.

## Faults

`POST /_control {"provider": "openai" | "anthropic" | "all", "mode": ...}`. Optional limits: `count` (calls), `key`, `model`,
`route` (`chat` or `embeddings`; without it an OpenAI fault also hits embeddings, and they use up `count`).
`DELETE /_control` removes everything, `mode: "ok"` only the matching ones.

| mode | |
|---|---|
| `error` | `status`, default 500. OpenAI 503 and Claude 529 say overloaded |
| `timeout` | never answers |
| `slow` | first byte after `delay_ms`, default 3000 |
| `break_stream` | a few events, then the socket is destroyed (cut-off JSON without streaming) |
| `stream_error` | a few events, then the provider's error event |
| `bad_key` | 401 |
| `no_credit` | OpenAI 429 `type: insufficient_quota`, `code: credit_balance_exhausted`. Claude 402 `billing_error`; `status: 400` or `429` gives the other two documented forms |
| `rate_limit` | 429 with `retry-after` (`retry_after_s`, default 1) |
| `model_not_found` | 404 |

## Where the strict rules come from (read 23 Dec 2026)

- OpenAI: model page of `gpt-6-luna`, guides "Reasoning models", "Error codes", "Using GPT-6", and the parameter
  comments in the official `openai` package.
- Anthropic: "Errors", "Streaming", "Structured outputs schema rules" and "... on Claude 5.5 and earlier", "Handle tool calls",
  "Thinking with tool use", the Sonnet 5.6, Haiku 5.5 and API version 2026-10-21 migration guides, and the types in `@anthropic-ai/sdk`.

Not certain, chosen on the strict side: `stop` on `gpt-6-sol` (documented for luna only), `n` ("newer models reject it"),
penalties and `logit_bias` on GPT-6, the rules for OpenAI `strict` schemas (from earlier knowledge of the API, the page could not be read in
full), whether Haiku rejects thinking blocks after an edited history ("might or might not").
Error texts are close to the real ones but not guaranteed: match on status, type and code.

Not played: other models and endpoints, server tools, beta features, images (accepted, ignored), OpenAI custom tools, audio.
