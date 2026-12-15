"""Gunicorn settings for the render service.

Every log line goes through logjson (one JSON object per line, `severity`
included). The access log stays off: Cloud Run's request log already records
each request, and an access line would repeat the client address.
"""

accesslog = None


def on_starting(server):
    """Read the project id once, in the master, before any worker is forked."""
    import logjson

    logjson.set_project_id(logjson.load_project_id())

logconfig_dict = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {"json": {"()": "logjson.JsonFormatter"}},
    "handlers": {
        "stderr": {"class": "logging.StreamHandler", "stream": "ext://sys.stderr", "formatter": "json"},
        "null": {"class": "logging.NullHandler"},
    },
    "root": {"level": "WARNING", "handlers": ["stderr"]},
    "loggers": {
        "gunicorn.error": {"level": "INFO", "handlers": ["stderr"], "propagate": False},
        # Access lines are formatted but discarded.
        "gunicorn.access": {"level": "INFO", "handlers": ["null"], "propagate": False},
    },
}
