#!/usr/bin/env bash
# Switches the LOCAL system to real OpenAI and Anthropic models, or back.
#   qa/real-keys.sh            asks for the keys (you do not see them while you type), then restarts
#   qa/real-keys.sh --standin  back to the stand-in, no cost. Your keys stay in .env
# The keys only go into .env of this repository on your Mac, which git ignores. Nothing is printed.
set -euo pipefail
cd "$(dirname "$0")/.."
git check-ignore -q .env || { echo ".env is not ignored by git here. Nothing was changed"; exit 1; }
set_env() { # name, value from standard input
  python3 -c '
import os, re, sys
name, value = sys.argv[1], sys.stdin.read().strip()
if re.search(r"[\s\x27\"$#\\]", value): sys.exit("The value has a space, quote, $ or # in it. Nothing was changed")
s = open(".env").read(); line = f"{name}={value}"
s = re.sub(rf"^{name}=.*$", lambda _: line, s, flags=re.M) if re.search(rf"^{name}=", s, re.M) else s.rstrip("\n") + "\n" + line + "\n"
fd = os.open(".env.new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600); os.write(fd, s.encode()); os.close(fd); os.replace(".env.new", ".env")' "$1"
}
has() { grep -qE "^$1=.+" .env; }
if [ "${1:-}" = --standin ]; then printf true | set_env USE_STANDIN
else
  for name in OPENAI_API_KEYS ANTHROPIC_API_KEYS; do
    read -rsp "$name (empty keeps what is there): " value; echo
    if [ -n "$value" ]; then printf %s "$value" | set_env "$name"; echo "  saved"; elif has "$name"; then echo "  kept"; else echo "  $name is needed. Stopped, the stand-in stays on"; exit 1; fi
  done
  # What this local system may spend in a day, in rupees. Your limits at the providers are the hard ones.
  printf 50 | set_env DAILY_CAP_INR_EVAL
  printf 150 | set_env DAILY_CAP_INR_SEEDED
  printf false | set_env USE_STANDIN
fi
echo "Restarting ..."
docker compose --env-file .env -f infra/docker-compose.yml up -d --no-build --wait > /dev/null 2>&1 || { echo "Something is not healthy: docker compose --env-file .env -f infra/docker-compose.yml ps -a"; exit 1; }
# Answers of the other mode must not come out of the cache.
jar=$(mktemp); trap 'rm -f "$jar"' EXIT; A=http://localhost:8000/api/admin
curl -s -o /dev/null -c "$jar" -X POST $A/login -H 'content-type: application/json' -d '{"email":"admin@tomato.test","password":"admin-local-only"}'
curl -s -o /dev/null -w 'cache emptied: %{http_code}\n' -b "$jar" -X POST $A/cache/purge-all -H 'content-type: application/json' -d '{"reason":"switched between real models and the stand-in"}'
echo "Now: USE_STANDIN=$(sed -n 's/^USE_STANDIN=//p' .env)"
