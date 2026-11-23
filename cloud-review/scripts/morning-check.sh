#!/bin/bash
# Snapshot what the research runs actually produced, independent of any Claude
# session being open. Writes logs/morning-check-<date>.txt.
cd /Users/mahin/alpaca-claude-trader/cloud-review || exit 1
DAY=$(date '+%Y-%m-%d')
OUT="logs/morning-check-${DAY}.txt"
q(){ npx wrangler d1 execute trade-review --remote --json --command "$1" 2>/dev/null; }
{
  echo "=== morning check $(date '+%Y-%m-%d %H:%M:%S %Z') ==="
  echo
  echo "--- research runs today ---"
  q "SELECT run_key, scheduled_hour, status, outcome, failure_reason, used_context, used_market, used_proposal FROM research_runs WHERE run_key LIKE 'research-$(date '+%Y%m%d')%' ORDER BY scheduled_hour" |
    python3 -c "
import sys,json,re
t=sys.stdin.read(); m=re.search(r'^\[',t,re.M)
rows=json.JSONDecoder().raw_decode(t[m.start():])[0][0]['results'] if m else []
if not rows: print('  (no runs recorded yet)')
for r in rows: print('  hour=%-3s %-9s %-15s fail=%-16s ctx/mkt/prop=%s/%s/%s'%(r['scheduled_hour'],r['status'],str(r['outcome']),str(r['failure_reason']),r['used_context'],r['used_market'],r['used_proposal']))"
  echo
  echo "--- cards created today (what the Proposals tab shows) ---"
  q "SELECT state, reason, json_extract(payload,'\$.order.symbol') AS sym, json_extract(payload,'\$.order.side') AS side, json_extract(payload,'\$.order.qty') AS qty, json_extract(payload,'\$.order.limitPrice') AS lim, substr(created_at,1,19) AS created, substr(expires_at,1,19) AS expires FROM trade_intents WHERE created_at >= '${DAY}' ORDER BY created_at" |
    python3 -c "
import sys,json,re
t=sys.stdin.read(); m=re.search(r'^\[',t,re.M)
rows=json.JSONDecoder().raw_decode(t[m.start():])[0][0]['results'] if m else []
if not rows: print('  NO CARDS CREATED TODAY')
for r in rows: print('  %-5s %-4s qty=%-14s limit=%-9s %-9s %-12s created %s expires %s'%(r['sym'],r['side'],r['qty'],r['lim'],r['state'],str(r['reason'])[:12],r['created'],r['expires']))"
  echo
  echo "--- Claude-created card receipts (total, all time) ---"
  q "SELECT COUNT(*) AS n FROM claude_trade_receipts" |
    python3 -c "
import sys,json,re
t=sys.stdin.read(); m=re.search(r'^\[',t,re.M)
print('  %s'%(json.JSONDecoder().raw_decode(t[m.start():])[0][0]['results'][0]['n'] if m else '?'))"
  echo
  echo "--- blocked proposals captured by the watcher ---"
  if [ -s logs/proposal-blocks.log ]; then
    grep "trade_proposal_blocked" logs/proposal-blocks.log | tail -10 || echo "  (none logged)"
  else
    echo "  (watcher log empty — no blocks recorded)"
  fi
  echo
  echo "--- account ---"
  q "SELECT COUNT(*) AS pending FROM trade_intents WHERE state='PENDING'" |
    python3 -c "
import sys,json,re
t=sys.stdin.read(); m=re.search(r'^\[',t,re.M)
print('  cards awaiting your approval right now: %s'%(json.JSONDecoder().raw_decode(t[m.start():])[0][0]['results'][0]['pending'] if m else '?'))"
} > "$OUT" 2>&1
echo "wrote $OUT"
