#!/usr/bin/env bash
# Puts one commit live on the AWS machine, and goes back to the one before if it does not work.
# Started by .github/workflows/deploy.yml through SSM, never by hand from a laptop:
#   deploy.sh <full commit id>
# Needs AWS_REGION, REGISTRY, BACKUP_BUCKET and LOG_GROUP, which the SSM document sets.
set -euo pipefail

ROOT="${ROOT:-/opt/tomato}"
REPO="$ROOT/repo"
APPS=(worker eval-runner refund-agent mcp-server admin provider-standin caddy)
HEALTH_TRIES="${HEALTH_TRIES:-60}"   # times 5 seconds
export AWS_REGION LOG_GROUP

say() { echo "[$(date -u +%H:%M:%S)] $*"; }
dc() { docker compose --env-file "$REPO/.env" -f "$REPO/infra/docker-compose.yml" -f "$REPO/infra/aws/compose.yml" "$@"; }

# .env = the settings in git + the secrets from the Parameter Store + this release. Values are in single
# quotes, so that Compose does not read a "$" in them as a variable. Nothing is printed.
write_env() {
  local commit="$1" secrets
  secrets=$(aws ssm get-parameters-by-path --region "$AWS_REGION" --path /tomato --with-decryption --output json) || return 1
  jq -e '[.Parameters[].Value | select(test("[\u0027\n]"))] | length == 0' <<< "$secrets" > /dev/null || { say "A value under /tomato has a quote or a line break in it"; return 1; }
  local key
  for key in SITE_ADDRESS OPENAI_API_KEYS ANTHROPIC_API_KEYS POSTGRES_PASSWORD CLICKHOUSE_PASSWORD REFUND_AGENT_API_KEY EVAL_RUNNER_API_KEY SEARCH_API_KEY MARKETING_API_KEY MCP_TOKEN; do
    jq -e --arg k "/tomato/$key" 'any(.Parameters[]; .Name == $k)' <<< "$secrets" > /dev/null || { say "/tomato/$key is missing. Run infra/aws/secrets.sh"; return 1; }
  done
  SITE=$(jq -r '.Parameters[] | select(.Name == "/tomato/SITE_ADDRESS").Value' <<< "$secrets")
  rm -f "$REPO/.env"
  (umask 077; {
    cat "$REPO/infra/aws/app.env"
    jq -r '.Parameters[] | "\(.Name | ltrimstr("/tomato/"))=\u0027\(.Value)\u0027"' <<< "$secrets"
    echo "PUBLIC_URL=https://$SITE"
    echo "IMAGE_PREFIX=$REGISTRY/tomato"
    echo "IMAGE_TAG=$commit"
  } > "$REPO/.env")
}

healthy() {
  local service="$1" id state i
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    id=$(dc ps -aq "$service" | head -1)
    state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2> /dev/null || true)
    if [ "$state" = healthy ] || [ "$state" = running ]; then return 0; fi
    sleep 5
  done
  say "$service is not healthy: $state"
  dc logs --tail 30 "$service" 2>&1 | tail -30 || true
  return 1
}

# (No grep -q here: it stops reading early, which makes curl fail.)
# Free checks through the public door. The paid ones run from GitHub afterwards (scripts/smoke.sh).
check_site() {
  local i
  local get=(curl -fsS -m 10 --resolve "$SITE:443:127.0.0.1")
  for ((i = 0; i < 24; i++)); do
    # The first start also waits for the certificate.
    if "${get[@]}" "https://$SITE/healthz" > /dev/null 2>&1; then break; fi
    sleep 5
  done
  "${get[@]}" "https://$SITE/healthz" > /dev/null || { say "/healthz does not answer over HTTPS"; return 1; }
  "${get[@]}" "https://$SITE/api/eval/providers" | grep openai > /dev/null || { say "/api/eval/providers is wrong"; return 1; }
  "${get[@]}" -L "https://$SITE/" | grep -i password > /dev/null || { say "The admin login page is missing"; return 1; }
  "${get[@]}" "https://$SITE/agent/" | grep -i refund > /dev/null || { say "The refund agent page is missing"; return 1; }
}

release() {
  local commit="$1"
  git -C "$REPO" checkout -q --force --detach "$commit" || return 1
  write_env "$commit" || return 1
  say "Getting the images"
  dc pull -q || return 1
  # One gateway at a time, so that the other one keeps answering. The first one also starts the stores
  # and the one-time job with migrations, topics and seed data.
  local service
  for service in gateway-1 gateway-2; do
    say "Starting $service"
    dc up -d --no-build "$service" && healthy "$service" || return 1
  done
  say "Starting the other services"
  dc up -d --no-build --remove-orphans || return 1
  for service in "${APPS[@]}"; do healthy "$service" || return 1; done
  # Caddy keeps the file it started with, also when git has put a new one in its place.
  if ! dc exec -T caddy cat /etc/caddy/Caddyfile | cmp -s - "$REPO/infra/caddy/Caddyfile"; then
    say "Restarting caddy, because its file has changed"
    dc restart caddy || return 1
  fi
  check_site
}

backup() {
  [ -n "$(dc ps -q --status running postgres 2> /dev/null)" ] || return 0
  say "Saving the database"
  dc exec -T postgres pg_dump -U tomato -d tomato -Fc | aws s3 cp - "s3://$BACKUP_BUCKET/$1.dump" --region "$AWS_REGION" --only-show-errors
}

nightly_backup() {
  cat > /etc/systemd/system/tomato-backup.service << UNIT
[Unit]
Description=Save the Tomato database to S3
[Service]
Type=oneshot
Environment=AWS_REGION=$AWS_REGION BACKUP_BUCKET=$BACKUP_BUCKET LOG_GROUP=$LOG_GROUP REGISTRY=$REGISTRY PATH=/usr/bin:/bin:/snap/bin HOME=/root
ExecStart=/bin/bash $ROOT/deploy.sh --backup
UNIT
  cat > /etc/systemd/system/tomato-backup.timer << 'UNIT'
[Unit]
Description=Every night at 03:00 in India
[Timer]
OnCalendar=*-*-* 21:30:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload && systemctl enable -q --now tomato-backup.timer
}

# Keeps the images of this release and the one before. ECR has the older ones.
clean_images() {
  docker images --format '{{.Repository}}:{{.Tag}}' | grep "^$REGISTRY/tomato/" | grep -v -e ":$1\$" -e ":${2:-none}\$" | xargs -r docker rmi > /dev/null 2>&1 || true
}

main() {
  exec 9> "$ROOT/lock"
  flock -w 1200 9 || { say "Another deploy is still running"; exit 1; }
  if [ "${1:-}" = --backup ]; then backup "nightly/$(date -u +%F)"; exit 0; fi

  local commit="$1" before=""
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { say "Usage: deploy.sh <full commit id>"; exit 1; }
  [ -f "$ROOT/live" ] && before=$(cat "$ROOT/live")
  say "Deploying $commit (live now: ${before:-nothing})"
  aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$REGISTRY" > /dev/null
  if [ -n "$before" ]; then backup "before/$commit"; fi

  if release "$commit"; then
    echo "$commit" > "$ROOT/live"
    nightly_backup
    clean_images "$commit" "$before"
    say "Live: https://$SITE is $commit"
    exit 0
  fi
  if [ -z "$before" ] || [ "$before" = "$commit" ]; then say "FAILED, and there is no earlier release to go back to"; exit 1; fi
  say "FAILED. Going back to $before"
  if release "$before"; then say "Back on $before. The new commit is not live"; else say "Going back FAILED too. Look at the machine"; fi
  exit 1
}
# In one block, because git replaces files while this runs.
main "$@"
