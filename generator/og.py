#!/usr/bin/env python3
"""Compose the 1200x630 Open Graph card SVG per credential (#69, v1.2 Track A).

A social unfurl (Slack/X/LinkedIn/Discord) wants a raster og:image at a fixed
1200x630. This authors the card as a self-contained SVG — the badge art on the
left, the credential title + issuer wordmark on a brand background on the right
— reusing the badge palette (colors.palette_for) and the embedded fonts
(gen.FONT_FACE) so palette and font stay single-sourced and deterministic. The
Node imaging/ layer rasterizes these to badges/{stem}.og.png.

Colors are authored as LITERAL palette values here (no CSS var(), unlike the
badge itself) so the card is renderer-agnostic; the nested badge keeps its
var(--token, fallback) form and is inlined by imaging/rasterize.ts at raster
time. Titles are sanitized into the embedded glyph subset (render.sanitize_title).
The nested badge carries its plate art (#131) through the same art.py lookup as
build.py and render.py — og.py passes explicit inputs, so it resolves art itself.

Usage:
    python3 og.py <outdir>   # write {course_id}.{slt_hash}.og.svg per non-skipped record
    python3 og.py <outdir> --art-dir <dir>
                              # art from <dir> instead of generator/art/ (tests).
                              # A flag, never an environment variable,
                              # so a placeholder can't leak into a production build.
"""
import argparse
import json
import os
import sys

import gen
import colors
import art
import style
from render import sanitize_title
from build import SKIP_COURSES, withheld

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "credentials.json")

W, H = 1200, 630
PAD = 72
BADGE_BOX = 486                     # rendered badge edge (px) on the card
BADGE_X = PAD                       # left inset
BADGE_Y = (H - BADGE_BOX) // 2      # vertically centered
COL_X = BADGE_X + BADGE_BOX + 64    # right text column start
COL_W = W - COL_X - PAD             # right column width


def _card_svg(rec, badge_art=art.NO_ART, badge_style=None):
    course_title = sanitize_title(rec["course_title"], keep=gen.ACCENTS) or "Andamio"
    module_title = sanitize_title(rec["module_title"], keep=gen.ACCENTS) or "Credential"
    course_id, slt_hash = rec["course_id"], rec["slt_hash"]

    styles = badge_style or style.committed()
    pal = styles.base_palette(course_id)                # base (dark field) palette
    badge = gen.render_svg(
        course_title=course_title, module_title=module_title,
        course_id=course_id, slt_hash=slt_hash, network="mainnet",
        image=badge_art.image_for(course_id, slt_hash),
        design=rec.get("design"),
        **styles.render_kwargs(course_id, slt_hash))

    deep, ink, raised = pal["deep"], pal["ink"], pal["raised"]
    prim, bone, slate, hair = pal["prim"], pal["bone"], pal["slate"], pal["hair"]

    def esc(s):
        return gen.esc(s)

    # Right column: eyebrow (course) -> hero (module title, wrapped) -> wordmark.
    # A title-only badge repeats its one title in both fields; show it once.
    title_only = rec.get("design") == gen.DESIGN_TITLE_ONLY
    clines, csz = gen.lay_title(course_title, 30, COL_W, 0.54, 22)
    if title_only:
        clines = []
    mlines, msz = gen.lay_title(module_title, 56, COL_W, 0.58, 34)

    p = []
    p.append(f'<svg xmlns="http://www.w3.org/2000/svg" '
             f'viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" '
             + (f'aria-label="Andamio credential — {esc(module_title)}">' if title_only else
                f'aria-label="Andamio credential — {esc(module_title)} ({esc(course_title)})">'))
    p.append('<defs>'
             '<style>' + gen.FONT_FACE +
             '.sans{font-family:"Archivo",sans-serif;}'
             '.mono{font-family:"Spline Sans Mono",monospace;}</style>'
             f'<radialGradient id="ogfield" cx="32%" cy="38%" r="90%">'
             f'<stop offset="0%" stop-color="{raised}"/>'
             f'<stop offset="66%" stop-color="{ink}"/>'
             f'<stop offset="100%" stop-color="{deep}"/></radialGradient>'
             '</defs>')
    # Brand background + a thin accent hairline down the column gutter.
    p.append(f'<rect width="{W}" height="{H}" fill="url(#ogfield)"/>')
    p.append(f'<rect width="{W}" height="{H}" fill="none" stroke="{hair}" '
             f'stroke-width="2"/>')

    # Nested badge art on the left, scaled to fit BADGE_BOX.
    scale = BADGE_BOX / 1024.0
    p.append(f'<g transform="translate({BADGE_X},{BADGE_Y}) scale({scale:.5f})">')
    p.append(badge)
    p.append('</g>')

    # Right text column, vertically centered as one block. block_h mirrors the
    # exact advance sequence below (eyebrow 30 + every course line + gap 20 +
    # every module line) so a wrapped course_title still centers correctly —
    # counting all of clines, not just the first line.
    line_h_c = int(csz * 1.18)
    line_h_m = int(msz * 1.12)
    gap_c = 20 if clines else 0
    block_h = 30 + len(clines) * line_h_c + gap_c + len(mlines) * line_h_m
    y = (H - block_h) // 2 + csz

    p.append(f'<text class="mono" x="{COL_X}" y="{y}" font-size="14" '
             f'letter-spacing="4" fill="{slate}">CREDENTIAL</text>')
    y += 30
    for ln in clines:
        p.append(f'<text class="sans" x="{COL_X}" y="{y}" font-size="{csz}" '
                 f'font-weight="600" fill="{bone}">{esc(ln)}</text>')
        y += line_h_c
    y += gap_c
    for ln in mlines:
        p.append(f'<text class="sans" x="{COL_X}" y="{y}" font-size="{msz}" '
                 f'font-weight="800" fill="{prim}">{esc(ln)}</text>')
        y += line_h_m
    y += 24
    p.append(f'<text class="sans" x="{COL_X}" y="{H - PAD}" font-size="20" '
             f'font-weight="600" letter-spacing="6" fill="{bone}" '
             f'opacity="0.85">ANDAMIO</text>')

    p.append('</svg>')
    return "".join(p)


def main():
    ap = argparse.ArgumentParser(description="Compose the OG card SVGs.")
    ap.add_argument("outdir")
    ap.add_argument("--art-dir", default=art.ART_DIR)
    args = ap.parse_args()
    out = args.outdir

    try:
        # whole dir, before any write
        badge_art = art.load(args.art_dir, skip_courses=SKIP_COURSES)
    except art.ArtError as e:
        sys.exit(f"❌ {e}")
    os.makedirs(out, exist_ok=True)
    data = [r for r in json.load(open(DATA)) if not withheld(r["course_id"], r["slt_hash"])]
    for rec in data:
        svg = _card_svg(rec, badge_art)
        open(os.path.join(out, f"{rec['course_id']}.{rec['slt_hash']}.og.svg"),
             "w").write(svg)
    print(f"wrote {len(data)} OG composition SVGs -> {out}/")


if __name__ == "__main__":
    main()
