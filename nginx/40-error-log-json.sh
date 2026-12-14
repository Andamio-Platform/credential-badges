#!/bin/sh
# Official nginx image hook: /docker-entrypoint.sh runs this before nginx starts.
# The Dockerfile points nginx's error_log at the FIFO below; this reader turns
# each error line into one JSON object on stdout (see error-log-to-json.awk).
set -eu

FIFO=/var/log/nginx/error.fifo
rm -f "$FIFO"
mkfifo -m 600 "$FIFO"

# Started before nginx on purpose: opening a FIFO for writing blocks until a
# reader exists, so nginx's own open waits for this reader. The reader only ends
# when something is wrong (a crash, or every writer closing the FIFO), so any
# exit is said on the log: nginx error lines would otherwise vanish quietly.
(
    awk -f /etc/nginx/error-log-to-json.awk < "$FIFO" || true
    printf '%s\n' '{"severity":"CRITICAL","message":"nginx error-log reader exited; nginx error lines are not being forwarded"}'
) &
