#!/bin/bash
# Waits until venitacoffee.com accepts connections again, then automatically
# runs the browser-backed scrape and writes product.sql.
set -u
URL="https://venitacoffee.com/"
OUT="product.sql"
ATTEMPTS=30
WAIT_SECONDS=120

for i in $(seq 1 "$ATTEMPTS"); do
  if curl -sS -o /dev/null --connect-timeout 8 --max-time 15 -A "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36" "$URL"; then
    echo "$(date +%H:%M:%S) site reachable — starting scrape"
    npm run dev -- scrape https://venitacoffee.com/shop \
      --out "$OUT" \
      --table venita_products \
      --browser \
      --skip-discovery \
      --concurrency 4 \
      --cache .cache/venita \
      --delay 0
    echo "$(date +%H:%M:%S) scrape finished"
    exit 0
  fi
  echo "$(date +%H:%M:%S) still blocked (attempt $i/$ATTEMPTS), retrying in ${WAIT_SECONDS}s"
  sleep "$WAIT_SECONDS"
done

echo "$(date +%H:%M:%S) gave up after $ATTEMPTS attempts — site still blocking this IP"
exit 1
