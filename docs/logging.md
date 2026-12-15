# Logging

Once running, all three Cloud Run services write one JSON object per line. Each line has:

- `severity`: `DEBUG`, `INFO`, `NOTICE`, `WARNING`, `ERROR`, `CRITICAL`, `ALERT` or `EMERGENCY`, or `DEFAULT` for an nginx error-log line whose level could not be read. Cloud Logging reads it as the level.
- `message`: the human-readable text.
- `logging.googleapis.com/trace`: `projects/<project>/traces/<trace-id>`. It is present on a line written while a request is being served, when the request's `traceparent` (W3C) or `X-Cloud-Trace-Context` header parses, and when the project id is known. The project id comes from the metadata server at boot. Locally, and in tests, the field is simply absent. A line therefore joins the platform request log for its request.
- Other context fields, where the emitter has them (for example `logger`, `exception`).

The platform request log is the record of requests. The services do not write a line per request.

| Service | Where the lines come from | Notes |
|---|---|---|
| Static host (nginx) | nginx's error log goes to a FIFO; `nginx/40-error-log-json.sh` starts a reader that runs `nginx/error-log-to-json.awk` | Error level `warn` and above. The severity follows nginx's level name. A message is cut to 512 bytes and ends in `...`: nginx waits on the FIFO when the reader falls behind, so the reader's cost per line is bounded. The access log is off. |
| Render service | `service/logjson.py`, configured by `service/gunicorn.conf.py` | Gunicorn's own lines, app warnings, and exceptions (the traceback goes in `exception`, so one failure is one line). The access log is off. |
| Issuer service | `issuer-service/src/log.ts` (one helper for every line) | Request-scoped lines carry the trace. Startup drift-check results are logged here too. |

Health and uptime probes (`/healthz` on the render and issuer services, and the static host's probes) write no application line.

Client privacy: a client's IP address and user agent are kept out of application log lines. nginx writes the client address in its `client:` field, which the reader removes, and a line that carries a user agent is cut at that field.

Tests: `scripts/ci/service-tests.sh` (render service), `scripts/ci/test-nginx-error-log.sh` (the nginx line conversion, run against the image's own awk in CI), and the issuer suite (`npm test` in `issuer-service/`).
