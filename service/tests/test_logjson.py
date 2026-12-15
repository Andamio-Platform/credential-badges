#!/usr/bin/env python3
"""Tests for the JSON log formatter, request trace and metadata project id.

Stdlib only. Runnable directly:
    python3 service/tests/test_logjson.py
"""
import io
import json
import logging
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SERVICE = os.path.dirname(HERE)
sys.path.insert(0, SERVICE)

import logjson  # noqa: E402
from logjson import JsonFormatter  # noqa: E402

TRACE = "0af7651916cd43dd8448eb211c80319c"
SPAN = "b7ad6b7169203331"
TP = f"00-{TRACE}-{SPAN}-01"


def _record(level, msg, *args, exc_info=None):
    rec = logging.LogRecord("badge", level, __file__, 1, msg, args, exc_info)
    return rec


def _fmt(rec):
    return JsonFormatter().format(rec)


def test_severity_mapping():
    cases = [(5, "DEBUG"), (10, "DEBUG"), (20, "INFO"), (30, "WARNING"), (40, "ERROR"), (50, "CRITICAL")]
    for levelno, want in cases:
        assert logjson.severity_for(levelno) == want, (levelno, want)
    print("  ✅ python levels map to severity DEBUG/INFO/WARNING/ERROR/CRITICAL")


def test_line_is_one_json_object_with_severity_and_message():
    logjson.set_project_id(None)
    line = _fmt(_record(logging.WARNING, "cache.get failed for %s", "k1"))
    assert "\n" not in line
    obj = json.loads(line)
    assert obj["severity"] == "WARNING"
    assert obj["message"] == "cache.get failed for k1"
    assert obj["logger"] == "badge"
    assert "logging.googleapis.com/trace" not in obj
    print("  ✅ one JSON line: severity, message, logger; no trace without a project id")


def test_exception_stays_on_one_line_with_traceback_in_a_field():
    logjson.set_project_id(None)
    try:
        raise ValueError("boom")
    except ValueError:
        rec = _record(logging.ERROR, "badge request failed for %s", "/badges/x", exc_info=sys.exc_info())
    line = _fmt(rec)
    assert "\n" not in line, "traceback must not spill onto further physical lines"
    obj = json.loads(line)
    assert obj["severity"] == "ERROR"
    assert obj["message"] == "badge request failed for /badges/x"
    assert "Traceback" in obj["exception"] and "ValueError: boom" in obj["exception"]
    print("  ✅ log.exception -> a single JSON line with the traceback in `exception`")


def test_traceparent_parsing():
    assert logjson.parse_traceparent(TP) == TRACE
    for bad in [
        f"00-{TRACE.upper()}-{SPAN}-01",
        f"00-{TRACE[1:]}-{SPAN}-01",
        f"00-{TRACE}-{SPAN[1:]}-01",
        f"00-{TRACE}-{SPAN}",
        f"ff-{TRACE}-{SPAN}-01",
        f"00-{'0' * 32}-{SPAN}-01",
        "junk",
        "",
        None,
    ]:
        assert logjson.parse_traceparent(bad) is None, bad
    print("  ✅ traceparent: valid parses; uppercase, short, bad version, zero id, junk, absent refused")


def test_cloud_trace_context_parsing():
    assert logjson.parse_cloud_trace_context(f"{TRACE}/12345;o=1") == TRACE
    assert logjson.parse_cloud_trace_context(TRACE) == TRACE
    for bad in [f"{TRACE}/abc;o=1", f"{TRACE}/1;o=2", TRACE.upper(), "x", None]:
        assert logjson.parse_cloud_trace_context(bad) is None, bad
    print("  ✅ X-Cloud-Trace-Context: <trace>[/span][;o=0|1] parses; malformed refused")


def test_trace_id_for_environ_precedence():
    env_both = {"HTTP_TRACEPARENT": TP, "HTTP_X_CLOUD_TRACE_CONTEXT": "1" * 32 + "/1;o=1"}
    assert logjson.trace_id_for_environ(env_both) == TRACE
    env_legacy = {"HTTP_X_CLOUD_TRACE_CONTEXT": f"{TRACE}/9;o=1"}
    assert logjson.trace_id_for_environ(env_legacy) == TRACE
    assert logjson.trace_id_for_environ({}) is None
    print("  ✅ trace from environ: traceparent first, legacy header second")


def test_trace_field_only_inside_a_request_and_only_with_project_id():
    logjson.set_project_id("my-proj")
    try:
        token = logjson.begin_request({"HTTP_TRACEPARENT": TP})
        try:
            obj = json.loads(_fmt(_record(logging.ERROR, "inside")))
            assert obj["logging.googleapis.com/trace"] == f"projects/my-proj/traces/{TRACE}"
        finally:
            logjson.end_request(token)
        obj = json.loads(_fmt(_record(logging.ERROR, "outside")))
        assert "logging.googleapis.com/trace" not in obj
        logjson.set_project_id(None)
        token = logjson.begin_request({"HTTP_TRACEPARENT": TP})
        try:
            obj = json.loads(_fmt(_record(logging.ERROR, "no project")))
            assert "logging.googleapis.com/trace" not in obj
        finally:
            logjson.end_request(token)
    finally:
        logjson.set_project_id(None)
    print("  ✅ trace field set only inside a request, and omitted when the project id is unknown")


class _FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_load_project_id_from_metadata_server():
    seen = {}

    def opener(req, timeout):
        seen["url"] = req.full_url
        seen["flavor"] = req.get_header("Metadata-flavor")
        seen["timeout"] = timeout
        return _FakeResponse(b"my-proj\n")

    assert logjson.load_project_id(opener=opener, timeout=1.0) == "my-proj"
    assert seen["url"] == logjson.PROJECT_ID_METADATA_URL
    assert seen["flavor"] == "Google"
    assert seen["timeout"] == 1.0
    print("  ✅ project id read from the metadata server with Metadata-Flavor and a short timeout")


def test_load_project_id_is_fail_soft():
    def unreachable(req, timeout):
        raise OSError("name or service not known")

    def junk(req, timeout):
        return _FakeResponse(b"<html>nope</html>")

    assert logjson.load_project_id(opener=unreachable) is None
    assert logjson.load_project_id(opener=junk) is None
    print("  ✅ metadata unreachable or junk: project id is None, never raises")


def test_gunicorn_config_routes_logs_as_json_and_keeps_access_log_off():
    # Run in a child process: dictConfig is process-global.
    code = (
        "import runpy, logging, logging.config\n"
        "cfg = runpy.run_path('gunicorn.conf.py')['logconfig_dict']\n"
        "logging.config.dictConfig(cfg)\n"
        "logging.getLogger('gunicorn.error').info('Booting worker with pid: 7')\n"
        "logging.getLogger('gunicorn.access').info('GET /x 200 1.2.3.4 ua')\n"
        "logging.getLogger('badge').warning('from app')\n"
    )
    out = subprocess.run(
        [sys.executable, "-c", code], cwd=SERVICE, capture_output=True, text=True, check=True
    )
    lines = [l for l in out.stderr.splitlines() if l.strip()]
    objs = [json.loads(l) for l in lines]
    msgs = [o["message"] for o in objs]
    assert "Booting worker with pid: 7" in msgs, msgs
    assert "from app" in msgs, msgs
    assert all(o["severity"] in {"INFO", "WARNING"} for o in objs), objs
    assert not any("1.2.3.4" in l for l in lines), "access log must stay off"
    print("  ✅ gunicorn config: error and app loggers emit JSON; access log writes nothing")


def test_gunicorn_hook_reads_the_project_id_once_before_workers_start():
    code = (
        "import runpy, logjson\n"
        "logjson.load_project_id = lambda *a, **k: 'boot-proj'\n"
        "ns = runpy.run_path('gunicorn.conf.py')\n"
        "assert logjson.get_project_id() is None\n"
        "ns['on_starting'](None)\n"
        "print(logjson.get_project_id())\n"
    )
    out = subprocess.run(
        [sys.executable, "-c", code], cwd=SERVICE, capture_output=True, text=True, check=True
    )
    assert out.stdout.strip() == "boot-proj", out.stdout
    print("  ✅ gunicorn on_starting sets the project id before any worker forks")


def test_service_dockerfile_starts_gunicorn_with_the_config_file():
    with open(os.path.join(SERVICE, "Dockerfile")) as f:
        cmd = [l for l in f if l.startswith("CMD")]
    assert cmd and "-c gunicorn.conf.py" in cmd[-1], cmd
    print("  ✅ service/Dockerfile CMD loads gunicorn.conf.py")


def _main():
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    failed = 0
    for t in tests:
        print(f"• {t.__name__}")
        try:
            t()
        except AssertionError as e:
            failed += 1
            print(f"  ❌ FAIL: {e}")
    print(f"\n{'❌' if failed else '✅'} {len(tests)-failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    _main()
