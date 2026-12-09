#!/usr/bin/env python3
"""Render badges/_placeholder.svg: the badge shown for a credential that has no
generated badge yet.

It is drawn in the Proof Rings layout so it reads as an Andamio credential badge
(field, two tick rings, light core plate, the Andamio logo in the center), but it
is deliberately NOT a proof:

  - each ring is one dashed circle: every tick is identical and evenly spaced,
    with no byte groups, no lit/dim split and no start marker, so the rings carry
    zero bits and cannot decode to a course_id or slt_hash;
  - there is no <metadata> and no <openbadges:credential> block, so decode.py and
    every verifier refuse it;
  - the palette is neutral grey, with no course color, and there is no course or
    module text.

Deterministic and offline, like build.py: the same inputs give the same bytes, and
tests/test_placeholder.py pins the committed file to this output.

Usage:
    python3 placeholder.py            # write ../badges/_placeholder.svg
    python3 placeholder.py <path>     # write elsewhere
"""
import base64
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUT = os.path.join(HERE, "..", "badges", "_placeholder.svg")
LOGO_PNG = os.path.join(HERE, "andamio-logo.png")

LABEL = "Andamio credential badge, not yet generated"

CX = CY = 512
R_OUT, R_IN = 472, 440          # the real badge's ring radii (gen.render_svg)
TICKS_OUT, TICKS_IN = 224, 256  # the real rings' tick counts (28 and 32 bytes x 8)
TICK_LEN, TICK_W = 9, 2.2

# Neutral grey. The field and ring band are a dark slate, the core plate a near-
# white with a faint grey tinge, matching the light-interior structure of real
# badges without any course hue.
DEEP, INK, RAISED = "#23262B", "#2B2F35", "#363B42"
HAIR = "#4B515B"
TICK = "#8A919C"
CORE_TOP, CORE_BOTTOM = "#FFFFFF", "#F2F3F5"

LOGO_W = 300                    # rendered width of the 239x44 logo raster


def _logo():
    """The Andamio logo as a data: URI and its rendered height. A raster, for the
    reason page.py gives: no vector form of the logo exists."""
    data = open(LOGO_PNG, "rb").read()
    # PNG IHDR: width and height are big-endian u32 at bytes 16..24.
    w = int.from_bytes(data[16:20], "big")
    h = int.from_bytes(data[20:24], "big")
    return "data:image/png;base64," + base64.b64encode(data).decode(), LOGO_W * h / w


def _uniform_ticks(radius, count):
    """`count` identical ticks at a constant pitch, drawn as one dashed circle:
    a stroke TICK_LEN wide, dashed TICK_W on and the rest of each pitch off.
    Identical ticks at a constant pitch hold no information, which is the point,
    and one element cannot carry the per-tick variation a real ring needs."""
    pitch = 2 * math.pi * radius / count
    return (f'<circle cx="{CX}" cy="{CY}" r="{radius}" fill="none" stroke="{TICK}" '
            f'stroke-width="{TICK_LEN}" stroke-dasharray="{TICK_W} {pitch - TICK_W:.4f}" '
            f'opacity="0.55"/>')


def render():
    """The placeholder SVG as a string."""
    logo_uri, logo_h = _logo()
    p = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" '
        f'width="1024" height="1024" role="img" aria-label="{LABEL}">',
        f'<title>{LABEL}</title>',
        '<defs>'
        f'<radialGradient id="field" cx="50%" cy="44%" r="62%"><stop offset="0%" stop-color="{RAISED}"/>'
        f'<stop offset="70%" stop-color="{INK}"/><stop offset="100%" stop-color="{DEEP}"/></radialGradient>'
        f'<linearGradient id="core" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="{CORE_TOP}"/>'
        f'<stop offset="100%" stop-color="{CORE_BOTTOM}"/></linearGradient>'
        '</defs>',
        f'<circle cx="{CX}" cy="{CY}" r="500" fill="url(#field)" stroke="{HAIR}" stroke-width="2"/>',
        f'<circle cx="{CX}" cy="{CY}" r="488" fill="none" stroke="{HAIR}" stroke-width="1.25" opacity="0.7"/>',
        _uniform_ticks(R_OUT, TICKS_OUT),
        _uniform_ticks(R_IN, TICKS_IN),
        f'<circle cx="{CX}" cy="{CY}" r="424" fill="none" stroke="{HAIR}" stroke-width="1.25" opacity="0.55"/>',
        f'<circle cx="{CX}" cy="{CY}" r="412" fill="url(#core)" stroke="{HAIR}" stroke-width="1.5"/>',
        f'<image href="{logo_uri}" x="{CX - LOGO_W / 2:.1f}" y="{CY - logo_h / 2:.1f}" '
        f'width="{LOGO_W}" height="{logo_h:.1f}" preserveAspectRatio="xMidYMid meet"/>',
        '</svg>',
    ]
    return ''.join(p)


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_OUT
    with open(out, "w", encoding="utf-8") as f:
        f.write(render())
    print(f"wrote {os.path.relpath(out, HERE)}")


if __name__ == "__main__":
    main()
