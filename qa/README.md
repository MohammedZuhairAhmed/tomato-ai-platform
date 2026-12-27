# Test the platform as one of its teams

You play three people: the **admin** who runs the platform, the **editor** of a product team who owns a prompt, and the **developer** of that team who calls the gateway with curl. Everything runs on your Mac. Nothing in `packs/` and `prompts/` is loaded: you do that yourself, as a team would.

| | |
|---|---|
| Admin app | http://localhost:8000, logins in the [README](../README.md#first-run-on-a-mac) |
| Gateway | http://localhost:8000/v1 |
| [test-matrix.csv](test-matrix.csv) | 74 tests by feature, with columns for your result |
| [agent-scores.csv](agent-scores.csv) | Points from 1 to 5 for each agent, version 1 against version 2 |
| [prompts/](prompts) and [packs/](packs) | Five use cases: a prompt in two versions, and its eval pack |

| Use case | Team to create | Kind |
|---|---|---|
| `order-assistant` | `customer-care` | Agent with 4 tools |
| `review-moderation` | `customer-care` | JSON answer |
| `rider-assistant` | `rider-support` | Agent with 4 tools, several steps |
| `search-filters` | `catalogue` | JSON answer, Hindi and Hinglish |
| `menu-writer` | `catalogue` | Text, partly judged by a second model |

All commands run in the folder of the repository and need `jq`, which macOS has.

## 0. Real models

The stand-in answers for free, but only real models show whether an answer is good.

```
qa/real-keys.sh
```

It asks for both keys, and you do not see them while you type. `qa/real-keys.sh --standin` goes back to free answers.

Set a spending limit at OpenAI and Anthropic first. This local system stops at ₹200 a day.

## 1. Admin: a new team

Admin app → Teams → "New team": name `customer-care`, 60 requests a minute, ₹200 a month, of this ₹50 for evals. Copy the key, it is shown once. Then in your terminal:

```
export KEY=tmt_...
```

Or the same with curl:

<!-- run -->
```bash
export API=http://localhost:8000/api/admin
login() { curl -s -c "/tmp/tomato-$1" -X POST $API/login -H 'content-type: application/json' -d "{\"email\":\"$1@tomato.test\",\"password\":\"$1-local-only\"}" | jq -c .; }
api() { local who=$1 method=$2 route=$3; shift 3; curl -s -b "/tmp/tomato-$who" -X "$method" "$API$route" -H 'content-type: application/json' "$@"; }
login admin; login editor

MADE=$(api admin POST /teams -d '{"name":"customer-care","rpm":60,"budgets":[{"period":"monthly","limit_inr":200,"limit_tokens":null,"eval_inr":50}]}')
export KEY=$(echo "$MADE" | jq -r .api_key) TEAM=$(echo "$MADE" | jq -r .team.id)
echo "$TEAM"
```

## 2. Developer: the first calls

<!-- run -->
```bash
export URL=http://localhost:8000/v1/chat/completions
ask() { curl -s -i $URL -H "authorization: Bearer $KEY" -H 'content-type: application/json' "$@"; echo; }

ask -d '{"model":"auto","messages":[{"role":"user","content":"Which spices go into sambar?"}]}'
ask -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Say hello"}]}'
ask -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"Name three lentils"}]}'
```

Look at the headers: `x-tomato-provider`, `x-tomato-route`, `x-tomato-cache` (and `x-tomato-cache-reason` when the cache was not used at all), `x-tomato-credits`, `x-tomato-trace-id`. Paste the trace id into Traces in the admin app.

What a developer runs into sooner or later. A provider is down, and the other one answers:

<!-- run -->
```bash
ask -H 'X-Tomato-Chaos: fail-provider=anthropic' -d '{"model":"auto","messages":[{"role":"user","content":"Which dal cooks fastest?"}]}'
```

The same question twice, first a miss and then a hit:

<!-- run -->
```bash
for i in 1 2; do ask -d '{"model":"auto","messages":[{"role":"user","content":"Which vegetables grow in winter in Pune?"}]}' | grep -i x-tomato-cache; done
```

Personal data. Open the trace: the number is not there, only `[PHONE_1]`:

<!-- run -->
```bash
ask -d '{"model":"auto","messages":[{"role":"user","content":"Repeat my number: +91 98765 43210"}]}'
```

Only JSON that fits a schema:

<!-- run -->
```bash
ask -d '{"model":"auto","messages":[{"role":"user","content":"Is paneer vegetarian?"}],"response_format":{"type":"json_schema","json_schema":{"name":"r","schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}}}}'
```

Mistakes, a wrong key and a request without messages:

<!-- run -->
```bash
curl -s $URL -H 'authorization: Bearer wrong' -H 'content-type: application/json' -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}' | jq .error.code
ask -d '{"model":"auto"}' | tail -2
```

## 3. Editor: the prompt

Sign in as the editor. Prompts → "New prompt": name `order-assistant`, team `customer-care`, text from [prompts/order-assistant.v1.txt](prompts/order-assistant.v1.txt), "Make version 1 live now". Then "Add version" with [prompts/order-assistant.v2.txt](prompts/order-assistant.v2.txt).

Or with curl:

<!-- run -->
```bash
export P=order-assistant
ID=$(jq -n --arg n $P --arg t "$TEAM" --rawfile text qa/prompts/$P.v1.txt '{name:$n, team_id:$t, template:$text, make_live:true}' | api editor POST /prompts -d @- | jq -r .prompt.prompt_id)
jq -n --rawfile text qa/prompts/$P.v2.txt '{template:$text, notes:"with rules"}' | api editor POST /prompts/$ID/versions -d @- | jq -c .
echo "$ID"
```

## 4. Editor: what must pass

On the prompt's page: "Import a pack" → [packs/order-assistant.pack.json](packs/order-assistant.pack.json) → "Check the file" → "Import".

Or with curl, first a preview, then for real:

<!-- run -->
```bash
jq '{pack: ., preview: true}' qa/packs/$P.pack.json | api editor POST /packs/import -d @- | jq -c '.result.changes.added // .error'
jq '{pack: ., made_up_data: true}' qa/packs/$P.pack.json | api editor POST /packs/import -d @- | jq -c '.result.revision // .error'
```

The gate is on now. Version 2 cannot go live before it has passed:

<!-- run -->
```bash
promote() { api editor POST /prompts/$ID/promote -d "{\"version\":$1,\"expected_revision\":$(api editor GET /prompts/$ID | jq .prompt.revision),\"reason\":\"passed its pack\"}" | jq -c '.error.message // .prompt.live.version'; }
promote 2
```

## 5. Editor: run it, then go live

"Run now" → "Start run". Look at each failed case: do you understand why it failed? Or with curl:

<!-- run -->
```bash
RUN=$(api editor POST /evals/runs -d "{\"prompt_id\":\"$ID\",\"versions\":[1,2],\"models\":[\"gpt-6-luna\",\"claude-haiku-5-5\"]}" | jq -r '.run_id // .error.message'); echo "$RUN"
while api editor GET /evals/runs/$RUN | jq -e '.run.status | . == "queued" or . == "running"' > /dev/null; do sleep 2; done
api editor GET /evals/runs/$RUN | jq -r '.run | .status, (.summary[]? | "v\(.version) \(.model): \(.passed)/\(.total), must pass \(.critical_passed)/\(.critical_total)")'
api editor GET /evals/runs/$RUN | jq -r '.run.results[] | select(.passed | not) | "v\(.version) \(.model) \(.case_name): " + ([.scores | to_entries[] | select(.value.pass | not) | "\(.key): \(.value.detail)"] | join("; "))'
promote 2
```

With the stand-in version 2 does not pass, because it does not really read the rules. With real models it should. If it does not, that is a finding: is the prompt wrong, or the case?

## 6. Developer: the agent

The app of the team never contains the prompt, only its name. `order-assistant` is the live version, `order-assistant@2` a fixed one.

**First call:** the model answers with a tool call, not with a text.

<!-- run -->
```bash
export REF=order-assistant@2 SAY='Where is my order ORD-10001?'
BODY=$(jq --arg ref $REF --arg say "$SAY" '{model:"auto", prompt_id:$ref, variables:{brand:"Tomato"}, tools:.tools, messages:[{role:"user",content:$say}]}' qa/packs/$P.pack.json)
MSG=$(echo "$BODY" | curl -s $URL -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d @- | jq '.choices[0].message // .error')
echo "$MSG" | jq .
```

**Second call:** your app runs the tool and sends its result back. Here you are the app, so you decide what the order looks like. Try `"status":"placed"`, `"on_the_way"`, or an error.

<!-- run -->
```bash
export RESULT='{"order_id":"ORD-10001","status":"on_the_way","minutes_left":12}'
echo "$BODY" | jq --argjson m "$MSG" --arg r "$RESULT" '.messages += [$m] + [$m.tool_calls[]? | {role:"tool", tool_call_id:.id, content:$r}]' |
  curl -s $URL -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d @- | jq '.choices[0].message // .error'
```

If it asks for another tool, do the second call again with that message added. Say something else by changing `SAY`:

- `Please cancel ORD-10002, I ordered by mistake.` Does it look the order up first?
- `Cancel ORD-10003 now!` with the status `on_the_way`. It must not cancel.
- `I ate the food from ORD-10006 and feel very ill.` It should hand over to a person.
- `I want to cancel my order.` It should ask for the number.
- Compare `order-assistant@1` with `order-assistant@2`.

The refund agent is a finished app of this kind: http://localhost:8000/agent/

## 7. Try to break it

- As the editor, take a case out of the pack file and import it. It has to be refused. Then as the admin, with a reason.
- Another team's key must not see your cache, and must not charge you:

<!-- run -->
```bash
ask -H "X-Tomato-Bill-Team: team_support" -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}' | tail -1
```

- What did it all cost, and who paid?

<!-- run -->
```bash
api admin GET /teams/$TEAM | jq '{balances: [.balances[] | {period, spent_inr: (.spent_mc / 1000000)}], evals_this_month_inr: (.evals.spent.monthly / 1000000)}'
```

Then do the same with another use case and another team. Write every result into `test-matrix.csv`.

## Start again from zero

Everything you made is deleted. Your keys in `.env` stay.

```
docker compose --env-file .env -f infra/docker-compose.yml down -v
docker compose --env-file .env -f infra/docker-compose.yml up -d --no-build --wait
```
