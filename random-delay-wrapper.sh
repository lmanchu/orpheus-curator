#!/bin/bash
# Random delay wrapper for Twitter automation
# Adds 0-30 minutes random jitter before executing the actual script
# Usage: random-delay-wrapper.sh <max_delay_minutes> <script_path> [args...]
#
# Also has a random skip chance — some executions are skipped entirely
# to create irregular activity patterns that look more human.

MAX_DELAY_MINUTES="${1:-30}"
shift
SCRIPT_PATH="$1"
shift

# 15% chance to skip this execution entirely (makes pattern irregular)
SKIP_ROLL=$((RANDOM % 100))
if [ "$SKIP_ROLL" -lt 15 ]; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Randomly skipped this execution (roll=$SKIP_ROLL < 15)"
  exit 0
fi

# Random delay: 0 to MAX_DELAY_MINUTES minutes
DELAY_SECONDS=$(( RANDOM % (MAX_DELAY_MINUTES * 60) ))
DELAY_MINUTES=$(( DELAY_SECONDS / 60 ))

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Waiting ${DELAY_MINUTES}m ${DELAY_SECONDS}s before executing $(basename "$SCRIPT_PATH")"
sleep "$DELAY_SECONDS"

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Executing: node $SCRIPT_PATH $@"
exec /usr/local/bin/node "$SCRIPT_PATH" "$@"
