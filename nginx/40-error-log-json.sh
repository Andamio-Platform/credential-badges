#!/bin/sh
# Official nginx image hook: /docker-entrypoint.sh runs this before nginx starts.
# The Dockerfile points nginx's error_log at the FIFO below; this reader turns
# each error line into one JSON object on stdout (see error-log-to-json.awk).
set -eu

FIFO=/var/log/nginx/error.fifo
rm -f "$FIFO"
mkfifo -m 600 "$FIFO"

# Started before nginx on purpose: opening a FIFO for writing blocks until a
# reader exists, so nginx's own open waits for this reader. Its exit is said on
# the log, since nginx error lines would otherwise vanish quietly. A clean exit
# means every writer closed the FIFO: nginx has stopped, on shutdown or a crash;
# any other exit is the reader failing while nginx may still run. LC_ALL=C keeps
# awk's regex byte-based (see error-log-to-json.awk).
(
    status=0
    LC_ALL=C awk -f /etc/nginx/error-log-to-json.awk < "$FIFO" || status=$?
    if [ "$status" -eq 0 ]; then
        printf '%s\n' '{"severity":"INFO","message":"nginx error-log reader stopped: every nginx process closed the error log"}'
    else
        printf '{"severity":"CRITICAL","message":"nginx error-log reader exited with status %s; nginx error lines are not being forwarded"}\n' "$status"
    fi
) &
