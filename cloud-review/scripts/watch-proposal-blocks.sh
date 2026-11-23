#!/bin/bash
# Capture every blocked Claude trade proposal during the trading session.
#
# A blocked card returns a handled MCP error with HTTP 200, so it appears in no
# HTTP log and nothing persists it. The worker now console.logs
# {"event":"trade_proposal_blocked",...}; this tails that live and appends it to
# a file, because `wrangler tail` only streams while it is running.
#
# Started by com.tradereview.proposalwatch at 09:55 ET on weekdays.
cd /Users/mahin/alpaca-claude-trader/cloud-review || exit 1
LOG="logs/proposal-blocks.log"
DURATION="${WATCH_SECONDS:-24000}"          # ~6h40m: 09:55 -> ~16:35 ET
echo "=== watch start $(date '+%Y-%m-%d %H:%M:%S %Z') (${DURATION}s) ===" >> "$LOG"

npx wrangler tail trade-review --format json 2>>"$LOG" |
  grep --line-buffered "trade_proposal_blocked" |
  while IFS= read -r line; do
    printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$line" >> "$LOG"
  done &
PIPELINE=$!

( sleep "$DURATION"; kill -TERM "$PIPELINE" 2>/dev/null; pkill -f "wrangler tail trade-review" 2>/dev/null ) &
WATCHDOG=$!

wait "$PIPELINE" 2>/dev/null
kill "$WATCHDOG" 2>/dev/null
echo "=== watch end $(date '+%Y-%m-%d %H:%M:%S %Z') ===" >> "$LOG"
