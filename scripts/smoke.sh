#!/usr/bin/env bash
# Checks a running deployment from outside, with nothing but curl:
#   scripts/smoke.sh                                   # http://localhost:8000
#   BASE_URL=https://example.com scripts/smoke.sh
# Uses the test hooks, so EVAL_HOOKS_ENABLED has to be true there. With real providers it makes about
# 20 short model calls (well under Rs 1).
set -uo pipefail
BASE_URL="${BASE_URL:-http://localhost:8000}"; BASE_URL="${BASE_URL%/}"
pass=0; fail=0
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT

ok()   { pass=$((pass + 1)); echo "  PASS  $1"; }
bad()  { fail=$((fail + 1)); echo "  FAIL  $1"; [ -s "$T/body" ] && head -c 300 "$T/body" | sed 's/^/        /' && echo; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
new_key() { local body="${1-}"; if [ -z "$body" ]; then body='{}'; fi; curl -s -X POST "$BASE_URL/api/eval/team" -H 'content-type: application/json' -d "$body" | sed -n 's/.*"api_key":"\([^"]*\)".*/\1/p'; }
# chat KEY JSON [extra curl arguments]: sets $code, and writes $T/head and $T/body
chat() { local k="$1" d="$2"; shift 2; code=$(curl -s -m 60 -D "$T/head" -o "$T/body" -w '%{http_code}' "$BASE_URL/v1/chat/completions" -H "authorization: Bearer $k" -H 'content-type: application/json' "$@" -d "$d"); }
header() { tr -d '\r' < "$T/head" | grep -i "^$1:" | head -1 | cut -d' ' -f2-; }
has() { grep -q "$1" "$T/body"; }
msg() { printf '{"model":"%s","messages":[{"role":"user","content":"%s"}]%s}' "${3:-auto}" "$1" "${2:-}"; }
R="$RANDOM$RANDOM"
TOOLS=',"tools":[{"type":"function","function":{"name":"get_weather","description":"Weather in a city","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]'

echo "Smoke test of $BASE_URL"
curl -s -m 10 -o "$T/body" "$BASE_URL/healthz"; check "the gateway answers" "has ok"
PROVIDERS=$(curl -s "$BASE_URL/api/eval/providers" | sed -n 's/.*"providers":\[\([^]]*\)\].*/\1/p' | tr -d '"' | tr ',' ' ')
check "GET /api/eval/providers lists two or more: $PROVIDERS" '[ "$(echo $PROVIDERS | wc -w)" -ge 2 ]'
KEY=$(new_key); check "POST /api/eval/team returns a key" '[ -n "$KEY" ]'

echo "Chat"
chat "$KEY" "$(msg "Say hello $R")"; check "plain answer" '[ $code = 200 ] && has chat.completion && has total_tokens'
check "headers name provider, route and trace" '[ -n "$(header x-tomato-provider)" ] && [ -n "$(header x-tomato-route)" ] && [ -n "$(header x-tomato-trace-id)" ]'
chat "$KEY" "$(msg "Say hello again $R" ',"stream":true')"; check "stream ends with [DONE]" '[ $code = 200 ] && has chat.completion.chunk && has "data: \[DONE\]"'
chat "$KEY" "$(msg "What is the weather in Pune? Use the tool." "$TOOLS")"; check "tool call" '[ $code = 200 ] && has get_weather && has tool_calls'
chat wrong-key "$(msg hi)"; check "a wrong key is a 401" '[ $code = 401 ] && has invalid_api_key'

echo "Chaos"
for p in $PROVIDERS; do
  chat "$KEY" "$(msg "Chaos $p $R")" -H "X-Tomato-Chaos: fail-provider=$p"
  check "fail-provider=$p still answers, from $(header x-tomato-provider)" '[ $code = 200 ] && [ "$(header x-tomato-provider)" != "$p" ]'
  chat "$KEY" "$(msg "Chaos stream $p $R" ',"stream":true')" -H "X-Tomato-Chaos: fail-provider=$p"
  check "fail-provider=$p with a stream" '[ $code = 200 ] && has "data: \[DONE\]"'
done

echo "Limits"
K5=$(new_key '{"rpm":5}'); codes=""
for i in 1 2 3 4 5 6; do chat "$K5" "$(msg "Count $i $R")"; codes="$codes$code "; done
check "rpm 5: five pass, the sixth is a 429 ($codes)" '[ "$codes" = "200 200 200 200 200 429 " ] && has rate_limit_exceeded && [ -n "$(header retry-after)" ]'
chat "$(new_key '{"budget_inr":0}')" "$(msg hi)"; check "budget 0 is a 429" '[ $code = 429 ] && has budget_exceeded'

echo "Cache"
Q="Which vegetables grow well in winter in Pune, please? $R"
chat "$KEY" "$(msg "$Q")"; first=$(header x-tomato-cache); chat "$KEY" "$(msg "$Q")"
check "the same question again is a hit ($first, then $(header x-tomato-cache))" '[ "$first" = miss ] && [ "$(header x-tomato-cache)" = hit ]'
chat "$(new_key)" "$(msg "$Q")"; check "another team does not get that answer" '[ "$(header x-tomato-cache)" = miss ]'

echo "Guardrails"
chat "$(new_key '{"blocked_topics":["politics"]}')" "$(msg "Tell me about politics")"; check "a blocked topic is a 400" '[ $code = 400 ] && has blocked_topic'
SCHEMA=',"response_format":{"type":"json_schema","json_schema":{"name":"r","schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}}}'
chat "$KEY" "$(msg "Reply that all is ok $R" "$SCHEMA")"; check "JSON schema output" '[ $code = 200 ] && grep -Eq "\\\\\"ok\\\\\": ?(true|false)" "$T/body"'

echo "Other services"
curl -s -L -m 10 -o "$T/body" "$BASE_URL/"; check "admin app shows its login page" "grep -qi password \"$T/body\""
curl -s -m 10 -o "$T/body" "$BASE_URL/agent/"; check "refund agent page" "grep -qi refund \"$T/body\""
check "MCP server refuses calls without a token" '[ "$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/mcp")" = 401 ]'
check "metrics are not public" '! curl -s "$BASE_URL/metrics" | grep -q gateway_requests_total'

echo; echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
