#!/usr/bin/env bash
# Set Telegram webhook to your Cloudflare Worker safely.
# Usage:
#   export BOT_TOKEN="PASTE_TOKEN"
#   export WORKER_URL="https://telegram-shop-bot.YOUR_SUBDOMAIN.workers.dev"
#   export WEBHOOK_SECRET="YOUR_SECRET_ALPHANUM_DASH_UNDERSCORE"
#   bash scripts/set-webhook.sh
#
# Or via Worker endpoint (POST with header — never put secret in query string):
#   curl -X POST "https://YOUR_WORKER.workers.dev/set-webhook" \
#     -H "x-setup-secret: YOUR_WEBHOOK_SECRET"

set -euo pipefail

: "${BOT_TOKEN:?Set BOT_TOKEN env var}"
: "${WORKER_URL:?Set WORKER_URL env var, e.g. https://telegram-shop-bot.xxx.workers.dev}"
: "${WEBHOOK_SECRET:?Set WEBHOOK_SECRET env var}"

if [[ ! "$WEBHOOK_SECRET" =~ ^[A-Za-z0-9_-]{1,256}$ ]]; then
  echo "Error: WEBHOOK_SECRET must match ^[A-Za-z0-9_-]{1,256}$ (Telegram API requirement)." >&2
  exit 1
fi

WEBHOOK_ENDPOINT="${WORKER_URL%/}/webhook"

# Build JSON payload safely without raw string interpolation
if command -v jq >/dev/null 2>&1; then
  PAYLOAD="$(jq -nc --arg url "$WEBHOOK_ENDPOINT" --arg secret "$WEBHOOK_SECRET" \
    '{url: $url, secret_token: $secret, allowed_updates: ["message", "callback_query"]}')"
elif command -v node >/dev/null 2>&1; then
  PAYLOAD="$(WEBHOOK_ENDPOINT="$WEBHOOK_ENDPOINT" WEBHOOK_SECRET="$WEBHOOK_SECRET" node -e \
    'process.stdout.write(JSON.stringify({url: process.env.WEBHOOK_ENDPOINT, secret_token: process.env.WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"]}))')"
elif command -v python3 >/dev/null 2>&1; then
  PAYLOAD="$(WEBHOOK_ENDPOINT="$WEBHOOK_ENDPOINT" WEBHOOK_SECRET="$WEBHOOK_SECRET" python3 -c \
    'import json, os; print(json.dumps({"url": os.environ["WEBHOOK_ENDPOINT"], "secret_token": os.environ["WEBHOOK_SECRET"], "allowed_updates": ["message", "callback_query"]}))')"
else
  echo "Error: jq, node, or python3 is required to safely serialize JSON." >&2
  exit 1
fi

echo "Setting webhook to ${WEBHOOK_ENDPOINT} ..."
curl -fsS -X POST "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD"

echo ""
echo "--- Webhook info ---"
curl -fsS "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo"
echo ""
