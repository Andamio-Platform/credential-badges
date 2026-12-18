# AGENTS.md

Orientation for coding agents working in this repo. Humans should start with
[`README.md`](README.md) for what this is and
[`docs/sitemap.md`](docs/sitemap.md) for every public URL the domain serves — this
file does not repeat them. It covers which operations destroy things quietly and the
conventions to know before editing. Domain terms (Baking, Class Achievement, Anchor Gate,
Validation Gate, Deterministic Re-sign) are defined in [`CONCEPTS.md`](CONCEPTS.md).

## What this repo publishes

Badges served at `credentials.andamio.io` are **signed, publicly served, permanent artifacts**.
A credential in the wild references its context and its signing key by URL for life. That shapes
almost every convention here: published bytes are frozen rather than edited, and anything that
changes what a signature was computed over is a breaking change even when nothing looks broken.

Never add operational procedures (key rotation, the compromise kill-switch, signing runs) or
infrastructure details to this public repo.

## Operations that destroy things quietly

These have all happened or come close. None of them fails loudly at the time.

- **`make badges` un-bakes every badge it regenerates.** A badge's signed credential lives inside
  its SVG; regenerating the art replaces the file and the signature is gone. Regenerating derived
  output (pages, registry, OG cards) is safe — `make badges` is not. Re-bake after any deliberate
  regeneration.
- **Never edit a published JSON-LD context in place.** Verifier document caches are unbounded, so
  a mutation makes correctly signed credentials fail deterministically at some verifiers and pass
  at others. Ship a new version URL instead. `tools/context-freeze.test.ts` enforces this.
- **Every KMS signing run must be transcribed**, so each one is attributable to a recorded run.
  The signing tooling writes transcripts automatically — do not sign by hand
  around it.
- **Validate one artifact before signing a batch.** A spec permitting a shape is not a verdict
  from the reference validator; the two have disagreed here twice.
- **Public copy must not claim more verifiability than an artifact supports.** Qualifiers that
  bound a claim are load-bearing — deleting one widens the claim rather than simplifying it.

## Conventions worth knowing before you edit

- **A guard asserts the emitted artifact, never the source that produces it.** A check that
  greps generator source or a proxy value passes while the served SVG or HTML is wrong; read the
  output file.
- **To prove a move changed nothing, diff without a pathspec or name both sides of it.**
  `git diff -M` applies the pathspec before rename detection, so `-- <destination>/` alone
  reports every moved file as a new one.
- **Tests must be wired into CI to count.** A suite that runs nowhere has already let a real
  regression land green here.
- **Test fixtures should not depend on transitional repo state.** Several suites once hunted for an
  unbaked badge; when every badge became baked they would have gone green by no longer testing
  anything. Synthesize the state a test needs.
- **The served-file allowlist is explicit.** `Dockerfile` copies allowlisted paths only, and
  `scripts/ci/check-allowlist.sh` fails the build if anything else would be served. Adding a public
  path is a deliberate, reviewed act.
- **Every service logs one JSON object per line** with `severity`, `message` and the request's
  trace, and never a client's IP address or user agent. Fields and where each service writes them:
  [`docs/logging.md`](docs/logging.md).
- **Releases are tag-routed** with non-overlapping patterns: `v[0-9]*.*.*` runs `deploy.yml`
  (static host), `vrender-*` runs `deploy-render.yml` (render service), `service-v*` runs
  `deploy-issuer.yml` (issuer service), `wc-v*` runs `publish-web-component.yml` (npm package).
- **Release version numbers come from this repo's tags.** A tag is the fact about what shipped.
  There is **one historical exception**: the `v1.1` release shipped inside `v1.0.9` and no
  `v1.1.x` tag was ever cut. `v1.0`, `v1.2` and `v1.3` line up with `v1.0.0`, `v1.2.0` and
  `v1.3.0`/`v1.3.1`, and everything from `v1.3.0` on is kept aligned — do not read the `v1.1`
  exception as an expectation that the two drift.
