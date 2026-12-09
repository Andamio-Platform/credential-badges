# Test fixtures: TEST-ONLY signing keys

`TEST-ONLY-ed25519-seeds.json` holds Ed25519 32-byte seeds (hex) and a
`did:example:` controller for hermetic signing tests. The keys are public
test material. They are committed on purpose, so they must never sign
anything real, never be published as a verification method of a real DID,
and never appear in `keys/registry.json`.

Nothing in this directory is served. `tools/` is in the `IGNORED_PREFIXES` of
`scripts/ci/check-allowlist.sh`, and neither Dockerfile copies it. The seeds
are raw hex rather than PEM so that secret scanners do not flag them as
private keys.

Use: `makeSeededSigner(controller, fragment, seedHex)` in
`issuer-service/test/seeded-signer.ts` turns a seed into a signer on the same
seam the production signer uses. It lives under `issuer-service/test/`, not
`src/`, so the production image never carries a signer built from a seed. The
tests in `issuer-service/test/` read this file.
