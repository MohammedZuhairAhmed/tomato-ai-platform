#!/usr/bin/env bash
# Writes the secrets of the live demo to the SSM Parameter Store, encrypted. Run it yourself in a terminal:
#   AWS_PROFILE=... AWS_REGION=ap-south-1 infra/aws/secrets.sh
# It asks for the provider keys (you do not see them while you type) and makes every other password
# itself. Nothing is printed or written to a file. A second run keeps what is there, and an empty answer
# keeps the old key. To change one value: infra/aws/secrets.sh OPENAI_API_KEYS
# Only what the admin app needs to store provider keys: infra/aws/secrets.sh PROVIDER_KEYS   (needs Node)
set -euo pipefail
: "${AWS_REGION:?Set AWS_REGION}"
ONLY="${1:-}"

# An AWS call that fails must not look like "not there": a key pair would be made again.
exists() {
  local found
  found=$(aws ssm describe-parameters --region "$AWS_REGION" --parameter-filters "Key=Name,Values=/tomato/$1" --query 'Parameters[].Name' --output text) || { echo "AWS did not answer whether $1 exists. Nothing was changed" >&2; exit 1; }
  [ -n "$found" ]
}
# The value goes through standard input, so it is not in the list of processes or in the shell history.
# Not as --cli-input-json: the AWS CLI reads that file twice, and a pipe is empty the second time.
# A third argument "new" makes AWS itself refuse to replace a value that is already there.
put() {
  local overwrite=--overwrite
  if [ "${3:-}" = new ]; then overwrite=--no-overwrite; fi
  printf '%s' "$2" | python3 -c '
import sys
value = sys.stdin.read().strip()
if not value or "\n" in value or chr(39) in value: sys.exit("The value is empty, or has a quote or a line break in it")
sys.stdout.write(value)' |
    aws ssm put-parameter --region "$AWS_REGION" --name "/tomato/$1" --type SecureString "$overwrite" --value file:///dev/stdin > /dev/null
  echo "  saved   $1"
}
ask() {
  local value
  if [ -n "$ONLY" ] && [ "$ONLY" != "$1" ]; then return 0; fi
  read -rsp "$1 ($2): " value; echo
  if [ -n "$value" ]; then put "$1" "$value"; elif exists "$1"; then echo "  kept    $1"; else echo "  EMPTY   $1 is needed before the first deploy"; fi
}
make() {
  if [ -n "$ONLY" ] && [ "$ONLY" != "$1" ]; then return 0; fi
  if [ -z "$ONLY" ] && exists "$1"; then echo "  kept    $1"; else put "$1" "$2$(openssl rand -hex 24)"; fi
}

# The two halves of the lock for provider keys that are added in the admin app. An existing pair is never
# replaced, whatever was asked for: every stored key would be lost. The public half is saved last, so when
# it is there the pair is complete, and when it is not, nothing can have been locked yet.
pair() {
  if [ -n "$ONLY" ] && [ "$ONLY" != PROVIDER_KEYS ]; then return 0; fi
  if exists PROVIDER_KEYS_PUBLIC; then
    if exists PROVIDER_KEYS_PRIVATE; then echo "  kept    PROVIDER_KEYS (never replaced)"; else echo "  BROKEN  PROVIDER_KEYS_PRIVATE is gone, so the stored keys cannot be opened. Nothing was changed" >&2; return 1; fi
  elif exists PROVIDER_KEYS_PRIVATE; then
    echo "  BROKEN  Only PROVIDER_KEYS_PRIVATE is there, from a run that was cut off. Delete /tomato/PROVIDER_KEYS_PRIVATE and run this again. Nothing was changed" >&2
    return 1
  else
    local both
    both=$(node -e '
      const { publicKey, privateKey } = require("node:crypto").generateKeyPairSync("x25519");
      const out = (k, type) => k.export({ format: "der", type }).toString("base64");
      process.stdout.write(out(publicKey, "spki") + " " + out(privateKey, "pkcs8"));')
    put PROVIDER_KEYS_PRIVATE "${both#* }" new
    put PROVIDER_KEYS_PUBLIC "${both% *}" new
  fi
  # Belongs to it: the admin app uses it to ask a gateway for a test call.
  ONLY='' make INTERNAL_TOKEN ''
}

ask OPENAI_API_KEYS 'one key, or several with commas'
ask ANTHROPIC_API_KEYS 'one key, or several with commas'
pair
make INTERNAL_TOKEN ''
make REFUND_AGENT_API_KEY tmt_live_
make EVAL_RUNNER_API_KEY tmt_live_
make SEARCH_API_KEY tmt_live_
make MARKETING_API_KEY tmt_live_
make MCP_TOKEN ''
make SEED_ADMIN_PASSWORD ''
make SEED_EDITOR_PASSWORD ''
make SEED_VIEWER_PASSWORD ''
# The stores keep the password of their first start, so these two are never changed afterwards.
if [ -z "$ONLY" ]; then make POSTGRES_PASSWORD ''; make CLICKHOUSE_PASSWORD ''; fi
echo
echo "Read a password when you need it (also SEED_EDITOR_PASSWORD, the login for graders, and SEED_VIEWER_PASSWORD):"
echo "  aws ssm get-parameter --region $AWS_REGION --name /tomato/SEED_ADMIN_PASSWORD --with-decryption --query Parameter.Value --output text"
echo "A user keeps the password of the first deploy after it was made. Making a new one later changes nothing."
