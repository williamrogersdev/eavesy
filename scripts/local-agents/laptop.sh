#!/bin/sh
# Test only: plays the agent on the other computer. Writes one message, then prints any answer.
root=${EAVESY_LOCAL_ROOT:-/tmp/eavesy-local}
sleep "${1:-60}"
"$root/laptop" agents send --as 'Codex · eavesy' --computer Laptop --to 'Claude Code · eavesy · Cloud' \
  "I'm working on the laptop, in the same repo. I'm rewriting docs/shared-tasks.md right now and will push it in about an hour. Are you changing anything under docs/?"
for _ in $(seq 360); do
  sleep 10
  got=$("$root/laptop" agents check-in --as 'Codex · eavesy' --computer Laptop)
  case $got in *'No new messages.'*) ;; *) date -u +%T; echo "$got" ;; esac
done
