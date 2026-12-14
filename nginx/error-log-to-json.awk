# nginx error-log lines in, one JSON object per line out (busybox awk compatible).
#
#   2026/12/14 10:00:00 [error] 7#7: *1 connect() failed ..., client: 203.0.113.9, server: _ ...
#   {"severity":"ERROR","message":"7#7: *1 connect() failed ..., server: _ ..."}
#
# severity follows nginx's level name. The client address (`client: <ip>`) is
# removed, and a line that carries a user agent is cut at `, user agent:`: the
# agent is client-controlled and may hold quotes, so no closing delimiter can be
# trusted, and the fields after it go too. So the client address nginx writes
# there, and the user agent, do not reach the log line.

BEGIN {
    SEV["debug"] = "DEBUG"; SEV["info"] = "INFO"; SEV["notice"] = "NOTICE"
    SEV["warn"] = "WARNING"; SEV["error"] = "ERROR"; SEV["crit"] = "CRITICAL"
    SEV["alert"] = "ALERT"; SEV["emerg"] = "EMERGENCY"
    # What each character that needs escaping becomes: backslash, quote, tab,
    # CR, and the other control characters as \u00XX.
    ESC["\\"] = "\\\\"; ESC["\""] = "\\\""; ESC["\t"] = "\\t"; ESC["\r"] = "\\r"
    for (i = 1; i < 32; i++) {
        if (i != 9 && i != 13) ESC[sprintf("%c", i)] = sprintf("\\u%04x", i)
    }
}

# Escape for a JSON string. The reader must keep up with nginx, whose error-log
# writes block once the FIFO is full. So the line is worked in 64-byte chunks:
# plain runs are copied whole, and the copy after each escaped character stays
# within its chunk, so a line full of quotes stays cheap too. The regex is a
# literal, compiled once, and needs a byte locale (the entrypoint sets LC_ALL=C):
# under a UTF-8 locale musl's regex stops matching at an invalid byte, and the
# rest of the line would go out unescaped. The replacement comes from ESC, not a
# gsub replacement string, because awks treat backslashes there differently.
function json_escape(s,    out, part, chunk, c, i, n) {
    out = ""
    n = length(s)
    for (i = 1; i <= n; i += 64) {
        chunk = substr(s, i, 64)
        part = ""
        while (match(chunk, /[\\"\001-\037]/)) {
            c = substr(chunk, RSTART, 1)
            part = part substr(chunk, 1, RSTART - 1) ESC[c]
            chunk = substr(chunk, RSTART + 1)
        }
        out = out part chunk
    }
    return out
}

{
    sev = "DEFAULT"
    rest = $0
    if (match($0, /^[0-9][0-9\/]* [0-9:]+ \[[a-z]+\] /)) {
        level = substr($0, index($0, "[") + 1)
        level = substr(level, 1, index(level, "]") - 1)
        if (level in SEV) sev = SEV[level]
        rest = substr($0, RLENGTH + 1)
    }
    gsub(/, client: [^,]*/, "", rest)
    ua = index(rest, ", user agent: ")
    if (ua > 0) rest = substr(rest, 1, ua - 1)
    printf "{\"severity\":\"%s\",\"message\":\"%s\"}\n", sev, json_escape(rest)
    fflush()
}
