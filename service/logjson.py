"""Structured service logging, stdlib only.

Every line is one JSON object with `severity` (Cloud Logging's level field).
A line written while a request is being served also carries
`logging.googleapis.com/trace` (`projects/<project>/traces/<trace-id>`), taken
from the request's `traceparent` or `X-Cloud-Trace-Context` header. The project
id is read once at boot from the metadata server; when it is unknown (local
runs, tests) the trace field is omitted. Exception tracebacks go in an
`exception` field so one log call is always one line.
"""
import contextvars
import json
import logging
import re
import urllib.request

TRACE_FIELD = "logging.googleapis.com/trace"
PROJECT_ID_METADATA_URL = "http://metadata.google.internal/computeMetadata/v1/project/project-id"

_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$")
_CLOUD_TRACE_RE = re.compile(r"^([0-9a-f]{32})(?:/\d+)?(?:;o=[01])?$")
_PROJECT_ID_RE = re.compile(r"^[a-z][a-z0-9-]{4,61}[a-z0-9]$")
_ZERO_TRACE = "0" * 32

_project_id = None
_trace_id = contextvars.ContextVar("logjson_trace_id", default=None)


def severity_for(levelno):
    """Python logging level -> Cloud Logging severity."""
    if levelno < logging.INFO:
        return "DEBUG"
    if levelno < logging.WARNING:
        return "INFO"
    if levelno < logging.ERROR:
        return "WARNING"
    if levelno < logging.CRITICAL:
        return "ERROR"
    return "CRITICAL"


def get_project_id():
    return _project_id


def set_project_id(project_id):
    global _project_id
    _project_id = project_id


def parse_traceparent(value):
    """W3C traceparent -> 32-hex trace id, or None."""
    m = _TRACEPARENT_RE.match(value or "")
    return m.group(1) if m and m.group(1) != _ZERO_TRACE else None


def parse_cloud_trace_context(value):
    """X-Cloud-Trace-Context -> 32-hex trace id, or None."""
    m = _CLOUD_TRACE_RE.match(value or "")
    return m.group(1) if m and m.group(1) != _ZERO_TRACE else None


def trace_id_for_environ(environ):
    """32-hex trace id from a WSGI environ, or None. `traceparent` wins."""
    return (parse_traceparent(environ.get("HTTP_TRACEPARENT"))
            or parse_cloud_trace_context(environ.get("HTTP_X_CLOUD_TRACE_CONTEXT")))


def begin_request(environ):
    """Scope the request's trace to the current context. Pair with end_request."""
    return _trace_id.set(trace_id_for_environ(environ))


def end_request(token):
    _trace_id.reset(token)


def _current_trace():
    trace_id = _trace_id.get()
    project = get_project_id()
    if not trace_id or not project:
        return None
    return f"projects/{project}/traces/{trace_id}"


class JsonFormatter(logging.Formatter):
    """One JSON object per record, no trailing newline."""

    def format(self, record):
        out = {
            "severity": severity_for(record.levelno),
            "message": record.getMessage(),
            "logger": record.name,
        }
        trace = _current_trace()
        if trace:
            out[TRACE_FIELD] = trace
        if record.exc_info:
            out["exception"] = self.formatException(record.exc_info)
        return json.dumps(out)


def load_project_id(opener=None, timeout=1.0):
    """Project id from the metadata server. Fail-soft: any problem gives None."""
    opener = opener or urllib.request.urlopen
    req = urllib.request.Request(PROJECT_ID_METADATA_URL, headers={"Metadata-Flavor": "Google"})
    try:
        with opener(req, timeout=timeout) as resp:
            value = resp.read().decode("utf-8", "replace").strip()
    except Exception:
        return None
    return value if _PROJECT_ID_RE.match(value) else None
