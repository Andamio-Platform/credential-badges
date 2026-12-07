#!/usr/bin/env python3
"""Tests for generator/placeholder.py, the generated badges/_placeholder.svg.

The placeholder must look like an Andamio credential badge and must never pass
for one. These tests pin both halves: the committed file is exactly the
generator's output, and nothing in it can be read as an on-chain credential.

Runnable directly (no third-party framework):
    python3 generator/tests/test_placeholder.py
"""
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
GEN = os.path.dirname(HERE)
REPO = os.path.dirname(GEN)
COMMITTED = os.path.join(REPO, "badges", "_placeholder.svg")
sys.path.insert(0, GEN)

import placeholder  # noqa: E402


def test_committed_file_is_generator_output():
    """badges/_placeholder.svg is byte-identical to placeholder.render(); a hand
    edit, or a generator change without `make placeholder`, fails here."""
    committed = open(COMMITTED, encoding="utf-8").read()
    assert committed == placeholder.render(), (
        "badges/_placeholder.svg differs from generator output; run `make placeholder`")
    print("  ✅ committed _placeholder.svg == placeholder.render()")


def test_render_is_deterministic():
    """Two renders, and a render written through the CLI, give the same bytes."""
    a, b = placeholder.render(), placeholder.render()
    assert a == b, "two renders differ"
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "p.svg")
        r = subprocess.run([sys.executable, os.path.join(GEN, "placeholder.py"), out],
                           capture_output=True, text=True)
        assert r.returncode == 0, f"placeholder.py failed: {r.stderr}"
        assert open(out, encoding="utf-8").read() == a, "CLI output differs from render()"
    print("  ✅ render() is deterministic and the CLI writes the same bytes")


def test_carries_no_credential():
    """No baked metadata and no OB3 credential block: nothing for a verifier to
    read, and decode.py refuses the file."""
    svg = placeholder.render()
    assert "<metadata" not in svg, "placeholder carries <metadata>"
    assert "openbadges" not in svg, "placeholder carries an openbadges credential"
    assert not re.search(r"[0-9a-f]{56}", svg.replace(_logo_payload(svg), "")), (
        "placeholder carries a hash-length hex string")
    r = subprocess.run([sys.executable, os.path.join(GEN, "decode.py"), COMMITTED],
                       capture_output=True, text=True)
    assert r.returncode != 0, "decode.py accepted the placeholder as a credential"
    print("  ✅ no metadata, no credential block, no hash; decode.py refuses it")


def test_rings_encode_nothing():
    """The ring band holds no per-tick geometry: no <line> ticks at all, only two
    dashed circles with one constant dash pattern each. One element with one
    pitch cannot vary tick by tick, so it cannot carry a single bit."""
    svg = placeholder.render()
    assert "<line" not in svg.replace("<linearGradient", ""), "placeholder draws <line> ticks"
    dashed = re.findall(r'<circle [^>]*stroke-dasharray="([\d.]+) ([\d.]+)"[^>]*/>', svg)
    assert len(dashed) == 2, f"expected two dashed tick rings, found {len(dashed)}"
    for on, off in dashed:
        assert float(on) == placeholder.TICK_W and float(off) > 0, (on, off)
    radii = sorted(int(r) for r in re.findall(
        r'<circle cx="512" cy="512" r="(\d+)"[^>]*stroke-dasharray', svg))
    assert radii == [placeholder.R_IN, placeholder.R_OUT], radii
    print("  ✅ rings are two constant-pitch dashed circles at the real ring radii")


def test_neutral_label_and_no_course_text():
    """Accessible name says what it is; no course or module text is drawn."""
    svg = placeholder.render()
    assert f'aria-label="{placeholder.LABEL}"' in svg
    assert f"<title>{placeholder.LABEL}</title>" in svg
    assert placeholder.LABEL == "Andamio credential badge, not yet generated"
    assert "<text" not in svg, "placeholder draws text"
    print("  ✅ labelled 'not yet generated'; no text drawn")


def _logo_payload(svg):
    m = re.search(r'href="(data:image/png;base64,[^"]+)"', svg)
    assert m, "placeholder has no Andamio logo"
    return m.group(1)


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
