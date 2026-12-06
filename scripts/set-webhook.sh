#!/usr/bin/env bash
# Set Telegram webhook to your Cloudflare Worker.
# Usage:
#   export BOT_TOKEN="PASTE_TOKEN"
#   export WORKER_URL="https://telegram-shop-bot.YOUR_SUBDOMAIN.workers.dev"
#   export WEBHOOK_SECRET="YOUR_SECRET"
#   bash scripts/set-webhook.sh
#
# Or simply open in browser:
#   https://YOUR_WORKER.workers.dev/set-webhook?secret=YOUR_WEBHOOK_SECRET

set -euo pipefail

: "${BOT_TOKEN:?Set BOT_TOKEN env var}"
: "${WORKER_URL:?Set WORKER_URL env var, e.g. https://telegram-shop-bot.xxx.workers.dev}"
: "${WEBHOOK_SECRET:?Set WEBHOOK_SECRET env var}"

echo "Setting webhook to ${WORKER_URL%/}/webhook ..."
curl -s -X POST "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d "{\"url\":\"${WORKER_URL%/}/webhook\",\"secret_token\":\"${WEBHOOK_SECRET}\",\"allowed_updates\":[\"message\",\"callback_query\"]}"

echo ""
echo "--- Webhook info ---"
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo"
echo ""
