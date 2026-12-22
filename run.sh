#!/usr/bin/env bash
# keeps the runner alive: restarts after any crash
cd "$(dirname "$0")"
while true; do npx tsx src/runner.ts; echo "$(date -Is) runner exited ($?), restarting in 15s" >> state/agent.log; sleep 15; done
