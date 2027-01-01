#!/bin/bash
# Runs a command with a time limit and tries again when it fails or runs out of time.
#
#   build/run-with-retry.sh <attempts> <seconds per attempt> <command> [arguments...]
#
# release.yml uses it for the macOS build: `hdiutil create` on the hosted runner
# sometimes never returns, and the job then sits until its own time limit.
#
# The command runs in its own process group, so a stop also ends what it started
# (electron-builder's hdiutil, for one). RETRY_CLEANUP, when set, is run by bash
# after every attempt that did not succeed, before the next one.
#
# Exit status: 0 as soon as one attempt succeeds, otherwise the last attempt's
# status (124 when it ran out of time), or 2 for bad arguments.

if [ "$#" -lt 3 ]; then
  echo "usage: $0 <attempts> <seconds per attempt> <command> [arguments...]" >&2
  exit 2
fi
attempts=$1
limit=$2
shift 2
case "$attempts$limit" in
  *[!0-9]*) echo "$0: attempts and seconds must be whole numbers" >&2; exit 2 ;;
esac
if [ "$attempts" -lt 1 ] || [ "$limit" -lt 1 ]; then
  echo "$0: attempts and seconds must be at least 1" >&2
  exit 2
fi

# Job control gives each background command its own process group.
set -m

status=1
attempt=1
while [ "$attempt" -le "$attempts" ]; do
  echo "== attempt $attempt of $attempts (limit ${limit}s): $*"
  "$@" &
  pid=$!
  marker=$(mktemp)
  (
    waited=0
    while [ "$waited" -lt "$limit" ]; do
      sleep 1
      waited=$((waited + 1))
      kill -0 "$pid" 2>/dev/null || exit 0
    done
    echo "timeout" > "$marker"
    echo "== attempt $attempt ran past ${limit}s, stopping it" >&2
    kill -TERM -- "-$pid" 2>/dev/null
    sleep 10
    kill -KILL -- "-$pid" 2>/dev/null
  ) &
  watchdog=$!
  wait "$pid"
  status=$?
  wait "$watchdog" 2>/dev/null
  if [ -s "$marker" ]; then
    status=124
  fi
  rm -f "$marker"
  if [ "$status" -eq 0 ]; then
    exit 0
  fi
  echo "== attempt $attempt failed with status $status" >&2
  if [ -n "$RETRY_CLEANUP" ]; then
    bash -c "$RETRY_CLEANUP" || true
  fi
  attempt=$((attempt + 1))
done
exit "$status"
