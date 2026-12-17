#!/usr/bin/env python3
"""Render-core: course_id + slt_hash -> on-demand badge SVG.

Collapses the offline fetch/build split into one request-time call: read the
titles (api_client, network-scoped key), apply the title fallback chain and
font-subset sanitization, pick the per-course palette, and render via
gen.render_svg. Deterministic given the title inputs.

A failed title read raises GatewayError — render_badge never invents a
blank badge; the service layer decides placeholder-vs-error and must not
cache the failure.
"""
import re
import unicodedata

import gen
import colors
import api_client
import art
import style
from fetch import clean_title   # hex(ascii) chain-title decode — reused, not reinvented

# The exact glyph set embed_fonts.py subsets into fonts.css. A title character
# outside this set renders as a missing-glyph box, so sanitize_title maps every
# title into it before rendering.
SAFE = set(chr(c) for c in range(0x20, 0x7F)) | set("‘’“”·•–—…")

# Transliterations for glyphs the subset lacks but course titles plausibly carry.
# (Accents are handled generically by NFKD below; these are symbols NFKD leaves.)
_TRANSLIT = {
    "×": "x", "÷": "/", "→": "->", "←": "<-", "↔": "<->",
    "≥": ">=", "≤": "<=", "≠": "!=", "≈": "~", "™": "(tm)", "®": "(r)",
    "©": "(c)", "€": "EUR", "£": "GBP", "°": "deg", "±": "+/-", " ": " ",
}


def sanitize_title(s, keep=frozenset()):
    """Map an arbitrary title into the embedded font subset so it always renders.
    Characters in `keep` pass through: a caller that ships the accent faces passes
    gen.ACCENTS.
    Accents are stripped via NFKD (é -> e); known symbols are transliterated;
    anything still outside the subset is dropped; runs of whitespace collapse."""
    if not s:
        return s
    s = "".join(_TRANSLIT.get(ch, ch) for ch in s)
    s = unicodedata.normalize("NFC", s) if keep else s
    s = "".join(ch if ch in keep else unicodedata.normalize("NFKD", ch) for ch in s)
    s = "".join(ch for ch in s if not unicodedata.combining(ch))  # drop accents
    s = "".join(ch if ch in SAFE or ch in keep else "" for ch in s)  # drop the rest
    return re.sub(r"\s{2,}", " ", s).strip()


def _module_title(rec):
    """Fallback chain for a module title (a newly issued credential may have
    no DB title yet):
    DB content.title -> first on_chain_slt (hex-decoded if needed) -> generic.
    `rec` is a module dict from api_client.get_titles, or None when the slt_hash
    isn't in the course's module set."""
    if rec and rec.get("title"):
        return rec["title"]
    for s in (rec or {}).get("on_chain_slts", []):
        t = clean_title(s)
        if t:
            return t
    return "Credential"


# Badge art (#131), validated and base64-encoded once at import; per-request
# lookup is a read of an immutable map, safe under gunicorn's threads. This load
# raises on bad art and is never caught: service/Dockerfile runs `art.py --check`
# at image build, so a built image cannot carry bad art, and falling back to "no
# art" would silently hide the failure.
BADGE_ART = art.load()

# Hand-set course styles (#157), validated once at import for the same reason:
# service/Dockerfile runs `style.py --check` at image build.
BADGE_STYLES = style.load()


def render_badge(course_id, slt_hash, network="mainnet", *, fetch_titles=None, badge_art=None,
                 badge_style=None):
    """Render the badge SVG for one credential. `fetch_titles` is an injection
    seam (defaults to api_client.get_titles) taking (course_id, network) and
    returning (course_title, modules). GatewayError from the read propagates.
    `badge_art` is the art lookup seam (defaults to BADGE_ART)."""
    fetch = fetch_titles or api_client.get_titles
    course_title, modules = fetch(course_id, network)

    ct = sanitize_title(course_title) or "Andamio"
    mt = sanitize_title(_module_title(modules.get(slt_hash))) or "Credential"
    styles = BADGE_STYLES if badge_style is None else badge_style
    image = (BADGE_ART if badge_art is None else badge_art).image_for(course_id, slt_hash)
    return gen.render_svg(course_title=ct, module_title=mt,
                          course_id=course_id, slt_hash=slt_hash,
                          network=network, image=image,
                          **styles.render_kwargs(course_id, slt_hash))


if __name__ == "__main__":
    import sys
    cid, slt = sys.argv[1], sys.argv[2]
    net = sys.argv[3] if len(sys.argv) > 3 else "mainnet"
    sys.stdout.write(render_badge(cid, slt, net))
