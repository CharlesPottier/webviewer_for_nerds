#!/usr/bin/env bash
# Starts the Math Notes viewer server (if not already running) and opens
# the browser.  Safe to run multiple times — won't spawn duplicate servers.

PORT=8000
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Check whether something is already listening on the port.
if ! ss -tlnp 2>/dev/null | grep -q ":${PORT} "; then
  nohup python3 -m http.server "$PORT" --directory "$DIR" \
    > /tmp/math-notes-server.log 2>&1 &
  # Brief pause so the server is ready before the browser tries to connect.
  sleep 0.4
fi

xdg-open "http://localhost:${PORT}"
