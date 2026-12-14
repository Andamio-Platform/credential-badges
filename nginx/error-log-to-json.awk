# nginx error-log lines in, one JSON object per line out (busybox awk compatible).
#
#   2026/12/14 10:00:00 [error] 7#7: *1 connect() failed ..., client: 203.0.113.9, server: _ ...
#   {"severity":"ERROR","message":"7#7: *1 connect() failed ..., server: _ ..."}
#
# severity follows nginx's level name. The client address (`client: <ip>`) is
# removed, and a line that carries a user agent is cut at `, user agent:`: the
# agent is client-controlled and may hold quotes, so no closing delimiter can be
# trusted, and the fields after it go too. A client's raw IP and user agent never
# appear in an application log line.

BEGIN {
    SEV["debug"] = "DEBUG"; SEV["info"] = "INFO"; SEV["notice"] = "NOTICE"
    SEV["warn"] = "WARNING"; SEV["error"] = "ERROR"; SEV["crit"] = "CRITICAL"
    SEV["alert"] = "ALERT"; SEV["emerg"] = "EMERGENCY"
    # Control characters other than tab and CR (those have short escapes).
    for (i = 1; i < 32; i++) {
        if (i != 9 && i != 13) CTRL[sprintf("%c", i)] = sprintf("\\u%04x", i)
    }
}

# Escape for a JSON string. Built one character at a time: gsub replacement
# strings treat backslashes differently across awk implementations.
function json_escape(s,    out, i, n, c) {
    out = ""
    n = length(s)
    for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (c == "\\") out = out "\\\\"
        else if (c == "\"") out = out "\\\""
        else if (c == "\t") out = out "\\t"
        else if (c == "\r") out = out "\\r"
        else if (c in CTRL) out = out CTRL[c]
        else out = out c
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
