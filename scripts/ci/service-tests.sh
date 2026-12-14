#!/usr/bin/env bash
# The render service's test suites: hermetic, stdlib-only (no pip install). CI's
# service-tests job and `make ci-local` both run this file, so the list of
# suites lives in one place.
set -euo pipefail
cd "$(dirname "$0")/../.."

python3 service/tests/test_app.py
python3 service/tests/test_cache.py
python3 service/tests/test_logjson.py
