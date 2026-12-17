#!/usr/bin/env python3
"""
Proof Rings (#04r) — LOCKED design, palette-driven, theme-ready.

Color is one addressable layer (CSS vars + literal fallback, svg-scoped, also
baked into metadata). Tokens split into two groups so the dark FRAME/RING zone
and the INTERIOR card can be themed independently:
  FRAME/RING : deep/ink/raised (field) · prim/prim_lt · sec/sec_lt · hair · extlabel
  INTERIOR   : core1/core2 (plate) · itext · imuted · iline · slt_label · ev_label
Defaults make interior mirror the dark field, so build_svg() with no args is the
canonical dark badge. A white-interior variant overrides only the INTERIOR group.

RINGS (curves only): outer = SLT_HASH, inner = EVIDENCE_HASH (256b/32B). CENTER:
titles hero; hashes small full single strings; "ANDAMIO" base mark. OB3 metadata
baked in. Transparent disc.
"""
import math, json, os, re

# Fonts: fonts.css (base64 @font-face, built by embed_fonts.py) is inlined so every
# SVG is self-contained (renders identically with no network). There is
# deliberately no network fallback: a missing file must fail here, not silently
# ship badges that fetch their faces from a third party.
_FONTCSS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts.css")
if not os.path.exists(_FONTCSS):
    raise FileNotFoundError(
        f"{_FONTCSS} is missing. It is committed (restore it with "
        f"`git checkout -- generator/fonts.css`); badges inline it and there is no "
        f"external font fallback.")
FONT_FACE = open(_FONTCSS).read()

# Accented Latin letters (Archivo only), a separate subset so FONT_FACE, which is
# inlined in every signed badge, never changes. A badge inlines it only when a
# title it draws needs it, so every other badge stays byte-identical.
ACCENT_FACE = open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                "fonts_accents.css")).read()
ACCENTS = frozenset(chr(c) for c in range(0xC0, 0x100) if c not in (0xD7, 0xF7))

# The CANON page faces (Inter + JetBrains Mono), a SEPARATE artifact from
# fonts.css above. Keep them apart: FONT_FACE is inlined into every badge SVG —
# the signed class artifacts, carrying proofValue — plus the OG cards, so a page
# restyle that reached it would rewrite 58 signed credentials. PAGE_FONT_FACE is
# read only by the HTML page generators. Same leaf-constant reasoning as HOST /
# ISSUER below: explainers.py and holder.py import it from here rather than
# coupling to page.py's heavy surface.
#
# page.py reads page_fonts.css directly rather than importing this, and its own
# test pins that; unifying the two readers is a tidy-up, not a behaviour change,
# and is deliberately left out of this change's scope.
_PAGE_FONTCSS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "page_fonts.css")
PAGE_FONT_FACE = (open(_PAGE_FONTCSS, encoding="utf-8").read()
                  if os.path.exists(_PAGE_FONTCSS) else "")

# Forever-public host + issuer name — the shared leaf constants for every page
# generator (page.py, explainers.py). gen.py is the common leaf both import, so
# these live here rather than coupling explainers.py to page.py's heavy surface.
HOST = "https://credentials.andamio.io"
ISSUER = "Andamio"

COURSE_TITLE = "Andamio for Developers"
MODULE_TITLE = "Transactions"
COURSE_ID    = "6348bba0f9b7d7e0353715ece5946f3b61de433d314e84dad313a677"          # 28 bytes
SLT_HASH     = "a891203913065a08e2c87ea57b808bb0f6efa4e57f36bc1412f7c2cdd846a045"  # 32 bytes (outer ring)
EVIDENCE     = "b60b006844447593f8b0b7fe98ccd5c2bf6e363579f4d273521f8037b5ee2e0f"  # 32 bytes (inner ring) [placeholder]
NETWORK      = "preprod"

CX=CY=512

BASE=["deep","ink","raised","prim","prim_lt","sec","sec_lt","bone","slate","hair"]
INT =["core1","core2","itext","imuted","iline","extlabel","slt_label","ev_label","ctitle","mtitle"]
ALLTOKENS=BASE+INT

PAL_ANDAMIO = dict(name="Andamio Navy",
    deep="#0C1325", ink="#121A2D", raised="#1B2540",
    prim="#EE6C3A", prim_lt="#F6A07A", sec="#5BB8D4", sec_lt="#9ED8E8",
    bone="#EAE6DD", slate="#6E7A98", hair="#2C3858")

def fill_defaults(pal):
    """Interior tokens default to the dark field so existing palettes render
    exactly as before; the white-interior transform overrides only these."""
    P=dict(pal)
    P.setdefault("core1",P["raised"]); P.setdefault("core2",P["ink"])
    P.setdefault("itext",P["bone"]);   P.setdefault("imuted",P["slate"])
    P.setdefault("iline",P["hair"]);   P.setdefault("extlabel",P["slate"])
    P.setdefault("slt_label",P["prim_lt"]); P.setdefault("ev_label",P["sec_lt"])
    P.setdefault("ctitle",P["itext"]);  P.setdefault("mtitle",P["itext"])
    return P

def ring_ticks(R, hexstr, color, hair):
    bytes_=[int(hexstr[i:i+2],16) for i in range(0,len(hexstr),2)]
    gs=360.0/len(bytes_); lead=(gs-8.0)/2.0
    lit=[]; dim=[]
    for bi,bv in enumerate(bytes_):
        g0=-90.0 + bi*gs
        for k in range(8):
            bit=(bv>>(7-k))&1; msb=(k==0)
            a=math.radians(g0+lead+(k+0.5)); c,s=math.cos(a),math.sin(a)
            if bit:
                L=18 if msb else 13; w=3.4 if msb else 2.6; r0,r1=R-L/2,R+L/2
                lit.append(f'<line x1="{CX+r0*c:.2f}" y1="{CY+r0*s:.2f}" x2="{CX+r1*c:.2f}" y2="{CY+r1*s:.2f}" stroke="{color}" stroke-width="{w}" stroke-linecap="round"/>')
            else:
                L=8 if msb else 5; r0,r1=R-L/2,R+L/2
                dim.append(f'<line x1="{CX+r0*c:.2f}" y1="{CY+r0*s:.2f}" x2="{CX+r1*c:.2f}" y2="{CY+r1*s:.2f}" stroke="{hair}" stroke-width="2" stroke-linecap="round" opacity="0.6"/>')
    return lit,dim

def quad_labels(R, color):
    out=[]
    for bi,deg in [(0,-90),(8,0),(16,90),(24,180)]:
        a=math.radians(deg); rr=R+16
        out.append(f'<text class="mono" x="{CX+rr*math.cos(a):.1f}" y="{CY+rr*math.sin(a)+4:.1f}" text-anchor="middle" font-size="12" fill="{color}" opacity="0.5">{bi:02d}</text>')
    return "".join(out)

def credential_json(P, *, course_title, module_title, course_id, slt_hash, network):
    return json.dumps({
        "@context":["https://www.w3.org/ns/credentials/v2",
                    "https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json",
                    "https://credentials.andamio.io/context/v1.jsonld"],
        "type":["VerifiableCredential","OpenBadgeCredential"],
        "issuer":"did:web:credentials.andamio.io","name":module_title,
        "credentialSubject":{"type":["AchievementSubject"],
            "achievement":{"type":["Achievement"],"name":module_title,
                           "description":f"{module_title} — {course_title}"}},
        "andamio:course":course_title,
        "andamio:onChainAnchor":{"network":network,"courseId":course_id,"sltHash":slt_hash},
        "andamio:theme":{k:P[k] for k in ALLTOKENS},
        "_note":"Presentation artifact. Colors are CSS vars (--token) overridable for theming; signed VC-JWT bakes into openbadges:credential verify= at issue time."
    },indent=2)

def esc(s):
    return (str(s).replace("&","&amp;").replace("<","&lt;").replace(">","&gt;")
            .replace('"',"&quot;").replace("'","&#39;"))

def fit_title(text, base, maxw=384.0, factor=0.56, floor=16):
    """Shrink a title's font-size so it fits maxw px; never grows past base.
    Short titles keep `base` (canonical renders unchanged)."""
    n=max(len(text),1)
    return max(min(base, int(maxw/(factor*n))), floor)

def _wrap2(text):
    """Split into at most 2 lines, breaking at the space nearest the middle."""
    mid=len(text)//2
    l=text.rfind(" ",0,mid); r=text.find(" ",mid)
    if l<0 and r<0: return [text]
    cut = r if l<0 else l if r<0 else (l if mid-l<=r-mid else r)
    return [text[:cut].strip(), text[cut:].strip()]

def lay_title(text, base, maxw, factor, min_one, floor=15):
    """Lay a title as 1 line at the largest size up to `base`; if that would drop
    below `min_one`, wrap to 2 lines instead (still sized to fill `maxw`).
    Returns (lines, font_size)."""
    n=max(len(text),1)
    one=min(base, int(maxw/(factor*n)))
    if one>=min_one or " " not in text:
        return [text], max(one, floor)
    lines=_wrap2(text)
    if len(lines)==1:
        return lines, max(one, floor)
    longest=max(len(l) for l in lines)
    return lines, max(min(base, int(maxw/(factor*longest))), floor)

# Plate art (#131): the hand-set image sits in the core plate under a scrim that
# keeps the titles and hashes legible, so the art reads as a tint. The opacity was
# tuned against a worst-case (hard checker) image, not only the flat placeholder:
# busy art is what defeats legibility. Loosening it later rewrites every
# art-bearing SVG and forces a re-bake of each signed one.
PLATE_SCRIM_OPACITY = "0.78"

def _plate_art(image, c):
    """Clipped image + scrim for the core plate. The clipPath geometry is the same
    in every badge, so an id collision between two inlined badges is harmless
    (a <pattern> fill would instead swap their pictures). The scrim fallback is a
    paren-free literal because imaging/rasterize.ts inlineCssVars rejects parens."""
    return (f'<defs><clipPath id="plate-art"><circle cx="{CX}" cy="{CY}" r="411"/></clipPath></defs>'
            f'<image href="{image}" x="{CX-412}" y="{CY-412}" width="824" height="824" '
            'preserveAspectRatio="xMidYMid slice" clip-path="url(#plate-art)"/>'
            f'<circle cx="{CX}" cy="{CY}" r="411" fill="{c("core1")}" fill-opacity="{PLATE_SCRIM_OPACITY}"/>')

# Badge designs Andamio can set on a credentials.json record (`design`). A record
# without one keeps the original COURSE / MODULE face byte for byte.
#   course-credential  the same two titles, with the credential labelled
#                      CREDENTIAL instead of MODULE (Issuer credentials)
#   title-only         one unlabelled title for a credential that stands alone;
#                      the record repeats it as course_title and module_title
#   cycle              a course whose modules are called Cycles: the course title
#                      is unlabelled, and "Cycle 1 - Title" draws as the label
#                      CYCLE 1 over the title. The record keeps the full name.
DESIGN_COURSE_CREDENTIAL = "course-credential"
DESIGN_TITLE_ONLY = "title-only"
DESIGN_CYCLE = "cycle"
DESIGNS = (DESIGN_COURSE_CREDENTIAL, DESIGN_TITLE_ONLY, DESIGN_CYCLE)
_CYCLE_RE = re.compile(r"^(Cycle \d+)\s*[-:·]\s*(\S.*)$")


def split_cycle(title):
    """"Cycle 1 - Title" -> ("CYCLE 1", "Title"). Raises ValueError otherwise."""
    m = _CYCLE_RE.match(title)
    if not m:
        raise ValueError(f"a cycle badge needs a title like 'Cycle 1 - Title', got {title!r}")
    return m.group(1).upper(), m.group(2).strip()


def check_design(design):
    """Return `design` if it is None or a known design, else raise ValueError."""
    if design is not None and design not in DESIGNS:
        raise ValueError(f"unknown badge design {design!r}; expected one of {DESIGNS}")
    return design


def render_svg(*, course_title, module_title, course_id, slt_hash, network, pal=PAL_ANDAMIO, image=None, logo=None, design=None, emblem=None):
    """Render a badge SVG from explicit inputs — no module globals are read or
    mutated, so concurrent calls with different inputs are safe (per-request use).
    `build_svg(pal)` is the legacy globals-driven wrapper around this.

    `image` is an optional data:image/jpeg URI (resolved by art.py) drawn inside
    the core plate. None emits nothing extra, so no-image output is unchanged.

    `logo` is an optional partner logo from style.py (#157): a dict with the
    validated inner markup, its viewBox size (vw, vh), and height, dx and gap.
    It sits above the COURSE label, and the block is re-balanced so the space
    above the logo equals the space between the last hash and ANDAMIO. None
    keeps the original layout byte for byte.

    `design` is one of DESIGNS, or None for the original COURSE / MODULE face
    (byte for byte). See DESIGNS above.

    `emblem` is an optional picture from style.py drawn between the titles and
    the hashes, in place of the divider: a dict with a data:image/png `uri` and
    its `height` and `width` on the canvas. Nothing overlaps it. None keeps the
    original layout byte for byte."""
    check_design(design)
    title_only = design == DESIGN_TITLE_ONLY
    COURSE_TITLE=course_title; MODULE_TITLE=module_title
    COURSE_ID=course_id; SLT_HASH=slt_hash; NETWORK=network
    P=fill_defaults(pal)
    def c(k): return f'var(--{k}, {P[k]})'
    R_OUT,R_IN=472,440
    # Per-credential badge (not per-person): both rings encode the credential's
    # on-chain identity — outer = course_id, inner = slt_hash (credential hash).
    # No evidence_hash (that is per-person and absent from shared badges).
    lit_o,dim_o=ring_ticks(R_OUT,COURSE_ID,c("prim"),c("hair"))
    lit_i,dim_i=ring_ticks(R_IN,SLT_HASH,c("sec"),c("hair"))
    cred=credential_json(P, course_title=COURSE_TITLE, module_title=MODULE_TITLE,
                         course_id=COURSE_ID, slt_hash=SLT_HASH, network=NETWORK)
    # palette vars live in a per-element style attribute (NOT a global `svg{}` rule)
    # so many SVGs can be inlined on one page without their colors colliding.
    var_style="".join(f"--{k}:{P[k]};" for k in ALLTOKENS)
    p=[]
    p.append('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
             'xmlns:openbadges="https://purl.imsglobal.org/ob/v3p0" '
             'viewBox="0 0 1024 1024" width="1024" height="1024" role="img" '
             f'style="{var_style}" '
             + (f'aria-label="Andamio credential — {esc(MODULE_TITLE)}">' if title_only else
                f'aria-label="Andamio credential — {esc(MODULE_TITLE)} ({esc(COURSE_TITLE)})">'))
    p.append('<metadata><![CDATA[\n'+cred+'\n]]></metadata>')
    p.append('<openbadges:credential verify=""><![CDATA[\n'+cred+'\n]]></openbadges:credential>')
    p.append('<defs>'
        '<style>'
        +FONT_FACE+(ACCENT_FACE if ACCENTS & set(COURSE_TITLE+MODULE_TITLE) else "")+
        '.sans{font-family:"Archivo",sans-serif;}.mono{font-family:"Spline Sans Mono",monospace;}'
        '</style>'
        f'<radialGradient id="field" cx="50%" cy="44%" r="62%"><stop offset="0%" stop-color="{c("raised")}"/><stop offset="70%" stop-color="{c("ink")}"/><stop offset="100%" stop-color="{c("deep")}"/></radialGradient>'
        f'<linearGradient id="core" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="{c("core1")}"/><stop offset="100%" stop-color="{c("core2")}"/></linearGradient>'
        '<filter id="glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2.4" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
        '</defs>')

    p.append(f'<circle cx="{CX}" cy="{CY}" r="500" fill="url(#field)" stroke="{c("hair")}" stroke-width="2"/>')
    p.append(f'<circle cx="{CX}" cy="{CY}" r="488" fill="none" stroke="{c("hair")}" stroke-width="1.25" opacity="0.7"/>')
    p.append(f'<circle cx="{CX}" cy="{CY}" r="{R_IN}" fill="none" stroke="{c("sec")}" stroke-width="1" opacity="0.16"/>')
    p.append('<g>'+''.join(dim_o)+''.join(dim_i)+'</g>')
    p.append('<g filter="url(#glow)">'+''.join(lit_i)+''.join(lit_o)+'</g>')
    # One small start marker at 12 o'clock (where byte 0 begins). No byte-index
    # numbers, no "BIT 0 CLOCKWISE" words — the read convention (top, clockwise)
    # lives in the baked metadata, not cluttering the face.
    p.append(f'<path d="M {CX} {CY-R_OUT-19} l 6 -11 l -12 0 z" fill="{c("prim")}" opacity="0.85"/>')

    p.append(f'<circle cx="{CX}" cy="{CY}" r="424" fill="none" stroke="{c("hair")}" stroke-width="1.25" opacity="0.55"/>')
    p.append(f'<circle cx="{CX}" cy="{CY}" r="412" fill="url(#core)" stroke="{c("hair")}" stroke-width="1.5"/>')
    if image:
        p.append(_plate_art(image, c))

    def T(y,s,size,fill,cls="mono",w=None,ls=None):
        a=f'<text class="{cls}" x="{CX}" y="{y}" text-anchor="middle" font-size="{size}" fill="{fill}"'
        if w: a+=f' font-weight="{w}"'
        if ls is not None: a+=f' letter-spacing="{ls}"'
        return a+f'>{s}</text>'

    # Center content: titles are the heroes (big, wrap to 2 lines when long);
    # course_id/slt_hash sit below the divider. The whole block is measured and
    # vertically centered, with the ANDAMIO maker's mark tiny at the very bottom.
    items=[]               # (rel_y, render(absolute_y))
    cur=[0.0]
    def emit(fn, advance): items.append((cur[0], fn)); cur[0]+=advance
    def text(s,size,fill,cls,w=None,ls=None):
        return lambda y,s=s,size=size,fill=fill,cls=cls,w=w,ls=ls: p.append(T(y,s,size,fill,cls,w,ls))

    cycle = design == DESIGN_CYCLE
    cycle_label, drawn_title = split_cycle(MODULE_TITLE) if cycle else (None, MODULE_TITLE)
    clines,csz = lay_title(COURSE_TITLE,34,500,0.54,24)
    mlines,msz = lay_title(drawn_title,60,520,0.58,40)
    EG=18  # gap from an eyebrow label's baseline to the title's cap-top (scales with title size)

    if logo:
        # The logo's top is the block's rel 0; COURSE's baseline sits `gap` below
        # its bottom plus the label's cap height. Placed by visual weight: `dx`
        # shifts a mark-plus-wordmark lockup off its bounding-box centre.
        LH=float(logo["height"]); LW=LH*logo["vw"]/logo["vh"]
        def _logo(y,LH=LH,LW=LW):
            p.append(f'<svg x="{CX-LW/2+logo["dx"]:.1f}" y="{y:.1f}" width="{LW:.1f}" height="{LH:.1f}" '
                     f'viewBox="0 0 {logo["vw"]:g} {logo["vh"]:g}" aria-hidden="true">{logo["markup"]}</svg>')
        emit(_logo, int(LH+logo["gap"]+8))
    center=0
    if not title_only:
        if cycle: cur[0]+=int(csz*0.72)
        else: emit(text("COURSE",11,c("imuted"),"mono",None,4), int(EG+csz*0.72))
        for ln in clines: emit(text(esc(ln),csz,c("ctitle"),"sans",600,None), int(csz*1.12))
        cur[0]+=22
        label = cycle_label or ("CREDENTIAL" if design == DESIGN_COURSE_CREDENTIAL else "MODULE")
        emit(text(label,15 if cycle else 11,c("imuted"),"mono",None,4), int(EG+msz*0.72))
    else:
        # One unlabelled title, centered between the logo and the divider: equal
        # space above (logo bottom to cap top) and below (last baseline to the
        # divider), computed from the logo gap and the title size so a title of
        # any length is centered. The shorter block is then balanced on the plate
        # the same way as the two-title design.
        above = (int(logo["gap"])+8) if logo else 0
        below = int(msz*1.06)+40
        center = max(0, (below-above)//2)
        cur[0]+=int(msz*0.72)+center
    for ln in mlines: emit(text(esc(ln),msz,c("mtitle"),"sans",800,None), int(msz*1.06))
    if emblem:
        cur[0]+=28-int(msz*1.06)          # 28px below the last title baseline
        emit(lambda y: p.append(f'<image href="{emblem["uri"]}" x="{CX-emblem["width"]/2:.1f}" y="{y:.1f}" '
                                f'width="{emblem["width"]:.1f}" height="{emblem["height"]:.1f}"/>'),
             emblem["height"]+48)
    else:
        cur[0]+=40-center
    div_rel=cur[0]; cur[0]+=0 if emblem else 54                                    # hashes pushed further down
    emit(text("COURSE_ID",11,c("ctitle"),"mono",None,3), 24)      # dark outer-ring (course) hue
    emit(text(COURSE_ID,15,c("itext"),"mono",None,0), 42)         # slightly larger
    emit(text("SLT_HASH",11,c("mtitle"),"mono",None,3), 24)       # dark inner-ring (module) hue
    emit(text(SLT_HASH,13,c("itext"),"mono",None,0), 0)           # slightly smaller

    start = 532 - cur[0]/2.0     # block shifted down (module title nearer circle center)
    if logo or emblem:
        # Equal gaps: (logo top - plate top) == (ANDAMIO baseline - last hash baseline).
        start = ((CY-412) + 884 - cur[0]) / 2.0
    for rel,fn in items: fn(start+rel)
    dy=start+div_rel
    if not emblem:
        p.append(f'<line x1="{CX-150}" y1="{dy:.1f}" x2="{CX+150}" y2="{dy:.1f}" stroke="{c("iline")}" stroke-width="1.25"/>')
    p.append(T(884,"ANDAMIO",9,c("imuted"),"sans",600,6))         # tiny, at the bottom
    p.append('</svg>')
    return ''.join(p)

def build_svg(pal=PAL_ANDAMIO):
    """Legacy entry point: render from the module-level COURSE_TITLE/MODULE_TITLE/
    COURSE_ID/SLT_HASH/NETWORK globals. Kept for `python3 gen.py` and colors.py's
    palette previews. New callers (the on-demand render service) use render_svg()."""
    return render_svg(course_title=COURSE_TITLE, module_title=MODULE_TITLE,
                      course_id=COURSE_ID, slt_hash=SLT_HASH, network=NETWORK, pal=pal)

def wrap(svg,px,bg):
    return ('<!doctype html><meta charset=utf-8>'
            f'<style>html,body{{margin:0;overflow:hidden}}body{{{bg}}}div{{width:{px}px;height:{px}px}}svg{{width:100%;height:100%;display:block}}</style>'
            f'<div>{svg}</div>')

CHECKER=("background-color:#20242e;background-image:"
         "linear-gradient(45deg,#2c313c 25%,transparent 25%,transparent 75%,#2c313c 75%),"
         "linear-gradient(45deg,#2c313c 25%,transparent 25%,transparent 75%,#2c313c 75%);"
         "background-size:48px 48px;background-position:0 0,24px 24px;")

if __name__=="__main__":
    svg=build_svg()
    open("badge.svg","w").write(svg)
    open("wrap-1024.html","w").write(wrap(svg,1024,CHECKER))
    open("wrap-white.html","w").write(wrap(svg,512,"background:#ffffff"))
    open("wrap-128.html","w").write(wrap(svg,128,"background:#0c1020"))
    print("wrote canonical badge.svg (frame/interior token split; dark canonical unchanged)")
