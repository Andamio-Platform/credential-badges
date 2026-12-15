#!/usr/bin/env bash
# Tests nginx/error-log-to-json.awk: sample nginx error lines in, the exact JSON
# lines out (severity mapping, client-address and user-agent stripping, the
# message length cap, JSON escaping). With IMAGE set, the awk the image ships runs (busybox awk, what
# production uses); otherwise the host awk. AWK_PROGRAM overrides the program
# under test (the red-before-green check uses a stub).
set -euo pipefail

cd "$(dirname "$0")/../.."
PROGRAM="${AWK_PROGRAM:-nginx/error-log-to-json.awk}"

run_awk() {
  if [ -n "${IMAGE:-}" ]; then
    docker run --rm -i -v "$PWD/$PROGRAM:/tmp/program.awk:ro" -e LC_ALL=C --entrypoint awk "$IMAGE" -f /tmp/program.awk
  else
    LC_ALL=C awk -f "$PROGRAM"
  fi
}

input="$(mktemp)"
expected="$(mktemp)"
trap 'rm -f "$input" "$expected"' EXIT

# Client address and user agent present in the input, absent from every output line.
cat >"$input" <<'LOG'
2026/12/14 10:00:00 [error] 7#7: *1 connect() failed (111: Connection refused) while connecting to upstream, client: 203.0.113.9, server: _, request: "GET /badges/x.svg HTTP/1.1", upstream: "http://127.0.0.1:9/badges/x.svg", host: "localhost:8080"
2026/12/14 10:00:01 [warn] 8#8: *2 bad path "/a\b", client: 2001:db8::7, server: _, user agent: "probe/1.0", request: "GET / HTTP/1.1"
2026/12/14 10:00:01 [warn] 8#8: *3 bad header, client: 198.51.100.4, user agent: "ev"il/2", request: "GET / HTTP/1.1"
2026/12/14 10:00:02 [debug] 9#9: m debug
2026/12/14 10:00:02 [info] 9#9: m info
2026/12/14 10:00:02 [notice] 9#9: m notice
2026/12/14 10:00:02 [crit] 9#9: m crit
2026/12/14 10:00:02 [alert] 9#9: m alert
2026/12/14 10:00:02 [emerg] 9#9: m emerg
2026/12/14 10:00:03 [error] 9#9: tab	and	tab
2026/12/14 10:00:04 no level here
LOG
# CR and another control character, which a heredoc line cannot hold cleanly.
printf '2026/12/14 10:00:05 [error] 9#9: cr\rand\001ctl\n' >>"$input"
# A byte that is not UTF-8, then a quote, a backslash and the last control byte.
printf '2026/12/14 10:00:06 [error] 9#9: a\377b"c\\d\037e\n' >>"$input"
# A long message of quotes: cut to 512 bytes ("9#9: " and 507 quotes) before escaping.
quotes() { printf "%${1}s" "" | tr ' ' '"'; }
printf '2026/12/14 10:00:07 [error] 9#9: %s\n' "$(quotes 600)" >>"$input"

cat >"$expected" <<'JSON'
{"severity":"ERROR","message":"7#7: *1 connect() failed (111: Connection refused) while connecting to upstream, server: _, request: \"GET /badges/x.svg HTTP/1.1\", upstream: \"http://127.0.0.1:9/badges/x.svg\", host: \"localhost:8080\""}
{"severity":"WARNING","message":"8#8: *2 bad path \"/a\\b\", server: _"}
{"severity":"WARNING","message":"8#8: *3 bad header"}
{"severity":"DEBUG","message":"9#9: m debug"}
{"severity":"INFO","message":"9#9: m info"}
{"severity":"NOTICE","message":"9#9: m notice"}
{"severity":"CRITICAL","message":"9#9: m crit"}
{"severity":"ALERT","message":"9#9: m alert"}
{"severity":"EMERGENCY","message":"9#9: m emerg"}
{"severity":"ERROR","message":"9#9: tab\tand\ttab"}
{"severity":"DEFAULT","message":"2026/12/14 10:00:04 no level here"}
{"severity":"ERROR","message":"9#9: cr\rand\u0001ctl"}
JSON
printf '{"severity":"ERROR","message":"9#9: a\377b\\"c\\\\d\\u001fe"}\n' >>"$expected"
printf '{"severity":"ERROR","message":"9#9: %s..."}\n' "$(quotes 507 | sed 's/"/\\"/g')" >>"$expected"

actual="$(run_awk <"$input")"
if ! diff <(printf '%s\n' "$actual") "$expected"; then
  echo "FAIL: nginx error-line JSON differs from the expected lines above" >&2
  exit 1
fi
if printf '%s\n' "$actual" | grep -Eq '203\.0\.113\.9|2001:db8|198\.51\.100\.4|probe/1\.0|il/2'; then
  echo "FAIL: a client address or user agent reached the output" >&2
  exit 1
fi
echo "nginx error-log JSON: $(printf '%s\n' "$actual" | wc -l) lines OK (${IMAGE:-host awk})"
