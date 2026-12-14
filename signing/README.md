# signing — the Andamio credential signing package

**This is production.** It holds the KMS signing path, the key-epoch status
list builder that backs the key-compromise kill switch, and the 58 signed
class artifacts every served badge is baked from. Two CI jobs run out of it.

## Why it lives here, and not in `tools/` or `scripts/`

Not `tools/` — that directory is **dependency-free by design** (its own
`package.json` says so, and the `did-pin` CI job runs it with no install).
This package carries real npm dependencies: `@digitalbazaar/*`, `jsonld`,
`jsonld-signatures`, plus a lockfile the `expansion-pin` job installs from.

Not `scripts/` — the nearest precedent, `scripts/verify-live/`, went there
because it is read-only and explicitly *not* part of the signing path. This
code **is** the signing path.

So it sits at top level, a sibling of `issuer-service/` and `imaging/`: a
self-contained package with its own manifest, lockfile, and CI job. That is
the shape this repo already uses for dependency-carrying modules.

**The two packages import each other, and one invariant holds that up.**
`sign.ts` and `bake-class.ts` import `../tools/gen-did-json.ts` and
`../tools/bake-signed-vc.ts`; in the other direction `tools/flip-status-bit.ts`
imports `../signing/status-list.ts`. That reverse edge only works because
`status-list.ts` imports nothing but `node:zlib`. **Add any npm import to
`status-list.ts` and the `did-pin` CI job breaks** — it runs `tools/` with no
install — while everything still passes locally, where `signing/node_modules/`
exists. Keep that one module dependency-free.

## Not to be confused with `issuer-service/`

Both sign credentials. They divide like this:

- **`signing/` (here)** — the operator-run batch CLI. Produces the committed
  class artifacts, builds and signs the status list, bakes signed credentials
  into `badges/*.svg`. One-shot, run deliberately, transcribed every time.
- **[`issuer-service/`](../issuer-service/README.md)** — the long-running
  service that signs on demand, per holder, for any registered badge.

`issuer-service/` was ported from this code; its `src/` header comments still
name the original `spike/signer-spike/` paths as dated provenance.

## Provenance

This package was `spike/signer-spike/` until it was promoted out. The name was
the only thing prototype about it — the signing, the artifacts, and the CI jobs
were all production. The prototype it grew from is retained as history at
[`archive/`](../archive/README.md).

Transcripts under [`transcripts/`](./transcripts/) record commands run against
the old `spike/signer-spike/` path and are **never rewritten** — every KMS
signing run must be attributable to a recorded transcript, so falsifying a
capture to tidy a path would break the attribution chain. A future auditor reconciling an audit entry
against a transcript should expect the pre-rename path there.

---

## Rung 6, hardened at Rung 8, finalized at Rung 8.3

One cryptographically signed OB3 Verifiable Credential for a **real mainnet
Andamio credential**, signed with the **production GCP KMS Ed25519 key**,
hard-gated on a **live on-chain anchor check**, and verified by independent
verifiers. The first time a real Andamio credential got a real signature.

The committed artifact is [`signed-credential.json`](./signed-credential.json) —
since Rung 8.3 in its FINAL production shape: the flat
`evidence` anchor dialect (`network`/`policyId`/`asset`/`claimTxHash`),
top-level `courseOwner` attribution (assessor omitted — the on-chain record
names none), and a `credentialStatus` BitstringStatusListEntry pointing at the
served key-epoch status list ([`status/key-epoch-2026-07.json`](../status/key-epoch-2026-07.json),
which covers key-2026-07; `statusPurpose: "suspension"`, one bit per key
version, the bit `keys/registry.json` gives the key, which is 0).

## The subject credential (full identifiers, re-derived live from Andamioscan)

| field | value |
|-------|-------|
| network | `mainnet` |
| alias | `james` |
| course id (mint policy) | `ae192632aabe00ed2042eaef596bc15f3887fa32e75e8f9b8fa516df` |
| slt_hash | `e9b5343186f83ed804a9fd87293a7378e3b237743b76d56da73b111d855631db` |
| claim tx hash | `7cb75099e81644b8ce2442e2cacf4e6dafdba54991a8599e0f88f5432dd2cb03` |
| slot | `190131814` |
| block_time (derived from slot) | `2026-06-17T12:08:25Z` |
| course / module | "Andamio Issuer" / "About Andamio Issuer" |
| recipient studentStateAsset | `gjames` (Access Token global-state asset, ASCII `g` + alias) |
| badge | <https://credentials.andamio.io/badges/ae192632aabe00ed2042eaef596bc15f3887fa32e75e8f9b8fa516df.e9b5343186f83ed804a9fd87293a7378e3b237743b76d56da73b111d855631db.svg> |

`validFrom` and `proof.created` are both pinned to the claim-tx `block_time`,
derived deterministically from the slot (mainnet Shelley formula), so neither
field varies with when the credential happens to be signed.

## The anchor-gate contract (`check-anchor.ts`)

Signing is **unreachable** unless a live Andamioscan read proves the anchor.
`sign.ts` calls `checkAnchor()` in-process before constructing any signer; a
failed anchor read exits with **zero KMS operations**. The gate asserts, against
`https://andamioscan.io` live:

1. `/api/v2/events/credential-claims/claim/{tx}` resolves (per-tx resolution —
   only classifier-confirmed claims live at that path), and its
   `(course_id, credentials[])` byte-equals the pinned `(courseId, sltHash)`,
   and its `alias` byte-equals the pinned recipient.
2. `/api/v2/transactions` indexes the tx as `StudentCourseCredentialClaim` at
   the pinned slot — located by **binary search over the slot-descending
   index** (O(log pages)), so the check stays valid however deep the tx sinks
   as mainnet history grows (issue #54, finding 5).
3. `/api/v2/courses/{courseId}/details` lists the sltHash among the course's
   modules, the module's SLT texts are non-empty, and
   **Blake2b-256 over their Plutus Data CBOR encoding equals the pinned
   sltHash** (the derivation of `slt_hash` from SLT text, matching the
   on-chain validator and the andamio CLI's `course credential verify-hash`) —
   the text that gets signed into `criteria.narrative` is exactly what the
   chain commits to (issue #54, finding 3).
4. `/api/v2/users/{alias}/courses/completed` contains the course.
5. block_time derived from the slot equals the pinned block_time.
6. The production badge SVG for `<courseId>.<sltHash>` returns HTTP 200.

`checkAnchor()` is **sealed**: it takes no parameters (the old test-only
subject override is gone — issue #54, finding 4, code half), and the `Anchor`
it returns is the single object `mapCredential` maps from. Refusal paths are
covered hermetically in `check-anchor.test.ts` (mocked `fetch`); the original
`transcripts/anchor-gate.txt` shows the Rung-6 gate passing on the real
subject and refusing a tampered slt_hash.

## Signing pipeline (`sign.ts`)

Data Integrity proof, cryptosuite `eddsa-rdfc-2022`, via
`@digitalbazaar/data-integrity`: RDFC-1.0 canonicalize proof config + document,
SHA-256 each, sign the concatenation. The custom signer seam supplies raw
Ed25519 only:

- **`--signer local`** (run first): ephemeral `node:crypto` Ed25519 key through
  the same `async sign({data})` seam — validates the plumbing end-to-end with
  a digitalbazaar verify, no KMS involved.
- **`--signer kms`**: exactly **one** `gcloud kms asymmetric-sign` call
  (Cloud KMS Ed25519 is PureEdDSA over the raw `data` bytes, never a digest;
  64-byte raw signature asserted, then base58btc-multibase encoded into
  `proofValue` by the suite). Before signing, the KMS public key (the key
  version named in `sign.ts`) is re-pinned against the **live**
  `https://credentials.andamio.io/.well-known/did.json` — mismatch refuses to
  sign.

`verificationMethod: did:web:credentials.andamio.io#key-2026-07`,
`proofPurpose: assertionMethod`.

The document loader is closed and allowlisted (W3C/OB3 contexts, the live
production Andamio context, the live production did:web document — nothing
else), and it refuses to canonicalize if the live
`https://credentials.andamio.io/context/v1.jsonld` drifts from the committed
`context/v1.jsonld`.

Rung-8 hardening (issue #54, findings 1 + 2):

- The LIVE guarantees are actually live: `did.json` is fetched from the
  network on **every** read (key pin, in-sign resolution, post-sign verify),
  and the context-drift guard compares the **network** copy against the
  committed context — a stale or poisoned `out/ctx-cache/` entry can never
  satisfy either (proven in `document-loader.test.ts`). A `--signer kms` run
  additionally clears the context cache at start, so even the immutable
  W3C/OB3 contexts are fetched fresh.
- The `vc.issue` fallback is narrowed to the one known urn-id data-model
  `TypeError` (`issue-error.ts`; on the pinned dependency set it is dead
  code — verified empirically). Any other error aborts the run.
- The signer seam must be invoked **exactly once** (kms mode: exactly one
  `gcloud kms asymmetric-sign` call), asserted before any artifact write, and
  the artifact is written atomically (temp file + rename) — a failed assert
  can never leave a partial artifact.

## Key-epoch status lists (one per key)

`keys/registry.json` lists every signing key. Each key owns one status list
(`statusListFile`, `statusListBit`) and an `epochStart`. A list carries its
covered key's suspension bit, and **any published key may sign any list**:

- a list's `validFrom` is the **covered** key's `epochStart`;
- a proof's `created` is the **signing** key's `epochStart`, so a re-sign by
  another key is deterministic;
- `encodedList` is carried over from the committed file whenever its bitstring
  is unchanged, so a re-sign never rewrites the list's unsigned content.
- Bit 0 of `status/key-epoch-2026-07.json` is key-2026-07. Seventy baked badges
  index it, so it never moves.

`sign-status-list.ts` builds and signs one list per run. It takes the covered
list explicitly and signs with the key named by `KMS_KEY_VERSION_NAME`:

```
cd signing
export KMS_KEY_VERSION_NAME="$(jq -r '.keys[] | select(.fragment=="<signing-fragment>") | .kmsKeyVersionName' ../keys/registry.json)"
npm run sign:status -- --list <covered-fragment> --signer kms|local [--out <path>]
```

- `--list` is required and has no default: the registry fragment of the list to
  build.
- `--signer kms` makes exactly one KMS signature and writes the covered list's
  `statusListFile`. It refuses, before any signature, when the signing key is not
  in the committed `.well-known/did.json`, when the anchor gate fails, or when the
  KMS public key differs from the registry entry or the committed `did.json`. If
  the live `did.json` already publishes the key, it must match too, and the
  proof is verified against the live document. A key that is not live yet (new
  in this change) is verified against the committed `did.json`, which ships in
  the same static-host deploy as the lists it signs. The transcript records
  which one was used.
- `--signer local` signs with an ephemeral key bound to the signing key's
  verification method and checks the result against the committed `did.json` with
  that one key swapped. It makes no KMS call and writes only `--out`, which must be
  outside `status/`.

Transcripts: every run that reached a signer writes one transcript, created
exclusively so that no run overwrites another. A `kms` run writes
`signing/transcripts/status-list-kms-list-<list>-signed-<signer>-<stamp>.txt`
(committed with the artifact). A `local` run writes under `signing/out/`
(git-ignored).

Operator procedure, in order:

1. **Dry run.** Run `--list key-2026-12 --signer local --out <scratch path>`
   with the key-2026-12 `KMS_KEY_VERSION_NAME`. Check the printed
   `proof.verificationMethod` and `proof.created`, and that the written list has
   `validFrom` `2026-12-01T00:00:00Z` and bit 0 clear. The run needs network for
   the anchor gate and the W3C contexts; the contexts are then cached under
   `signing/out/ctx-cache/`.
2. **Real run, the 2026-12 list.** Run `--list key-2026-12 --signer kms` with the
   key-2026-12 `KMS_KEY_VERSION_NAME`. Before `key-2026-12` is live, the key is
   pinned to the registry and the committed `did.json` and the proof is verified
   against the committed `did.json`. This writes `status/key-epoch-2026-12.json`
   and a transcript.
3. **Pins.** Run `shasum -a 256 ../status/key-epoch-2026-12.json` and paste the
   result into `COMMITTED_STATUS_FILE_SHA256["key-2026-12"]` in
   `status-list.test.ts`. Run `npm run test:expansion-pin`; its failure output
   prints the computed canonical hash for `status/key-epoch-2026-12.json`. Paste
   it into `STATUS_LIST_CANONICAL_SHA256` in `expansion-pin.dep-test.ts`. Then run
   `npm run test:status-list`.
4. **Re-sign the 2026-07 list.** Run `--list key-2026-07 --signer kms` with the
   key-2026-12 `KMS_KEY_VERSION_NAME`. Check that `git diff -- status/` changes
   only the `proof` block: `verificationMethod` becomes `#key-2026-12`, `created`
   becomes `2026-12-01T00:00:00Z`, and `proofValue` changes. Then repeat step 3 for
   key-2026-07 and its pins.

Validation. The external verifiers resolve `did:web` live: spruce
(`archive/verifier-spike/verifiers/spruce/run.sh <file>`, needs `cargo`) and the
1EdTech validator. They can check the committed artifacts only once the
`did.json` that publishes the signing key is live. The local dry run is signed by
an ephemeral key, so they cannot check it.

Gzip header byte. The committed lists carry the macOS gzip OS byte (`0x13`), and
a fresh build on Linux writes `0x03`. The tool avoids the difference by reusing
the committed `encodedList` whenever the bitstring is unchanged (the step-4
re-sign above). A new list, such as key-2026-12, takes whatever byte the running
platform writes. The committed file is the artifact, so that is fine.

### Withdrawn keys

A registry entry can carry `revoked: "<ISO 8601 UTC dateTime>"`, the W3C
`revoked` property (xsd:dateTime). Its tooling effects:

- **Signing is refused.** `activeKeyFromEnv` and `makeKmsSigner` refuse a
  withdrawn entry, so no tooling run or newly started issuer signs with it, even
  before `did.json` is regenerated. An issuer already running reads the registry
  and `did.json` at boot, so it stops signing with the key only once restarted.
- **It leaves `did.json`.** `tools/gen-did-json.ts` omits the key from
  `verificationMethod` and `assertionMethod`. `did.json` never carries `revoked`.
- **Its status list stays registered and served.** Withdrawal does not change the
  list's bits. Another published key re-signs that list with `sign-status-list.ts`,
  so credentials that point at the withdrawn key keep reading as suspended.

The validator refuses `revoked` on the last entry, the newest key. Publish the
replacement key first. It does not know which key an issuer's environment names,
so point the issuer at the replacement before withdrawing the old key. The operator procedure for withdrawing a key is in the
private operations runbooks, not in this repository.

## Repro commands

```
cd signing
npm install

# Every command reads KMS_KEY_VERSION_NAME (the full CryptoKeyVersion name of
# the signing key); it must have an entry in keys/registry.json.
npm run check-anchor     # anchor gate only; writes out/anchor.json
npm run map              # gate + unsigned credential; writes out/credential-unsigned.json
npm run sign:local       # gate + loopback sign/verify with an ephemeral key (no KMS)
npm run sign:status -- --list <fragment> --signer kms|local
                         # one status list (see "Key-epoch status lists" below)
npm run test:status-list # status-list proofs against the committed did.json (npm ci)
npm run sign:kms         # gate + key-pin check + ONE KMS sign + live-did verify
                         #   -> writes ./signed-credential.json
npm run verify           # standalone digitalbazaar verify of the committed artifact
                         #   (resolves production did:web live; add `-- --status live`
                         #   post-deploy to check the LIVE status list instead of the
                         #   committed file)
npm run test             # Rung-8 hardening tests — hermetic (mocked fetch, no KMS)
npm run resign-check     # ONE deterministic KMS re-sign of the committed artifact;
                         #   proves byte-stability, writes nothing

# CONTEXT_AHEAD_OF_LIVE_OK=1 is a PER-DEPLOY-WINDOW flag, not standing
# workflow: it exists only for the window between committing an additive
# context change and the deploy that publishes it, and signing/verify runs
# are prefixed with it ONLY inside that window (see Decisions #6 below).
# Once the live context matches the committed one, run without it — the
# strict-equality drift guard is the normal posture.

# spruce (independent verifier #1):
cd ../archive/verifier-spike/verifiers/spruce
./run.sh ../../../../signing/signed-credential.json

# 1EdTech public validator (headless file upload):
curl -X POST "https://verifybadge.org/api/validate?validatorId=OB30Inspector&other=" \
  -F "file=@signed-credential.json;type=application/json"
```

KMS access: `gcloud` authenticated as a principal permitted to read the
public key and sign with the key version.

## Verification results

Rung 8.3 (the current artifact — flat evidence + courseOwner + credentialStatus):

| verifier | result | transcript |
|----------|--------|------------|
| spruceid/ssi v0.16 (`spruce-verify`, production did:web resolved live, committed context vendored) | **VALID, errors=0, warnings=0** | `transcripts/rung83-spruce.txt` |
| spruceid/ssi v0.16 on the STATUS LIST credential (`status/key-epoch-2026-07.json`) | **VALID, errors=0, warnings=0** | `transcripts/rung83-spruce-status-list.txt` |
| digitalbazaar loopback (`verify-loopback.ts`, live did:web + status check) | **verified: YES** | `transcripts/rung83-digitalbazaar-loopback.txt` |
| 1EdTech public validator (headless) | 12/13 probes pass; 1 error from `EmbeddedProofProbe` — **expected until deploy**: the validator expands against the LIVE context, which gains the Rung-8.3 terms only when this branch deploys. Re-run post-deploy; expected 13/13. | `transcripts/rung83-1edtech-full.json` |

Rung 6/8.2 (the previous artifact, for the record):

| verifier | result | transcript |
|----------|--------|------------|
| spruceid/ssi v0.16 (`spruce-verify`, production did:web resolved live) | **VALID, errors=0, warnings=0** | `transcripts/spruce.txt` |
| digitalbazaar loopback (`verify-loopback.ts`, live did:web) | **verified: YES** | `transcripts/digitalbazaar-loopback.txt` |
| 1EdTech public validator (headless) | 12/13 probes pass; 1 error from its did:web resolver fetching the bare-domain DID at `/did.json` instead of the spec's `/.well-known/did.json` (fixed by the `/did.json` alias, PR #57) | `transcripts/1edtech.md`, `transcripts/1edtech-full.json` |

## Decisions taken (documented deviations)

1. ~~**No `credentialStatus` in this artifact.**~~ **SUPERSEDED at Rung 8.3.**
   The repo now hosts `/status/key-epoch-2026-07.json` (131,072-bit
   BitstringStatusList, `statusPurpose: "suspension"`, bit 0 = `key-2026-07`,
   signed by the production did:web via the hardened path —
   `sign-status-list.ts`), and the artifact carries the matching
   `BitstringStatusListEntry` (`statusListIndex: "0"` = the signing key
   version's registry position; see `status-list.ts`).
2. ~~**No top-level `courseOwner` / `assessor` fields.**~~ **SUPERSEDED at
   Rung 8.3.** The context update registers `courseOwner` and
   `assessor` in `context/v0.jsonld` (additive; existing terms byte-untouched),
   and the mapper emits `courseOwner`
   (`urn:andamio:mainnet:course-owner:gjames`). `assessor` stays omitted for
   THIS credential because the on-chain record names no assessor — an absent
   party is omitted, never blank-filled, so this is not a deviation.
3. ~~**The anchor rides inside `evidence` as nested blocks.**~~ **SUPERSEDED
   at Rung 8.3.** The context update registers the flat anchor terms
   (`network`, `policyId`, `asset`, `claimTxHash`) top-level, and the evidence
   entry now carries the flat dialect, the one anchor field set the mapper
   emits. `policyId` **is** the course id; `asset` is the recipient's
   Access Token global-state asset (`gjames`) — Course V2 mints no
   per-credential native asset (the claim burns the course-state token and
   updates the recipient's global state), so the student-state asset is the
   honest fill for the `asset` anchor field. The nested
   `onChainAnchor`/`onChainAttestation` scoped terms remain defined in the
   context (it evolves additively only) but are no longer emitted.
4. **`proof` committed in array form** (1EdTech OB3 Plain-JSON schema
   requirement, rung-1 finding #2).
5. **Rung 8.3 pre-deploy transitional state (context ahead of live).** The
   committed `context/v0.jsonld` is an additive superset of the live one until
   the next deploy ships it. Signing/verifying locally therefore ran with
   `CONTEXT_AHEAD_OF_LIVE_OK=1`, which the document loader honors ONLY when
   the committed context differs from the live fetch by nothing but NEW
   top-level term keys inside `"@context"` — an added key INSIDE an existing
   term's definition changes how existing documents expand and refuses like
   any other divergence (review follow-up ADV-2 tightened this; the earlier
   check accepted additions at any depth). Without the env var the strict
   equality gate is unchanged. This is a PER-DEPLOY-WINDOW flag, not standing
   workflow: set it only between committing an additive context change and
   the deploy that publishes it, then drop it. Until the deploy, third
   parties expanding against the LIVE context cannot reproduce the signature —
   the 1EdTech `EmbeddedProofProbe` failure below is exactly that, expected
   until deploy. Likewise `checkStatus` reads the COMMITTED `status/` file
   (the exact bytes the deploy will serve) because the status URL is 404
   until deploy; the live re-check happens post-tag.

   What "additive" does and does not guarantee (review follow-up ADV-4): the
   context change is **expansion-invariant for all SIGNED artifacts** —
   mechanically verified by `expansion-pin.dep-test.ts` (CI job
   `expansion-pin`), which expands the committed `signed-credential.json` and
   `status/key-epoch-2026-07.json` under the committed context and pins the
   canonical RDF dataset hash, so no future context PR can silently change
   what the committed proofs were computed over. It is NOT expansion-invariant
   for the 58 v1.0 UNSIGNED badges: their embedded credentials gain one
   previously-dropped triple (`network`, now registered and picked up via the
   compact-IRI key path). Harmless — no proofs exist on them, so there is no
   signature to break.

## Ladder state

Rung 7 baked the signed VC into the **live badge SVG**
(`/badges/ae192632aabe00ed2042eaef596bc15f3887fa32e75e8f9b8fa516df.e9b5343186f83ed804a9fd87293a7378e3b237743b76d56da73b111d855631db.svg`,
re-baked at Rung 8.3 with the final-shape artifact — `tools/bake-signed-vc.ts`),
so the picture of the badge carries its own independently verifiable
credential. Rung 8.1 shipped the `/did.json` alias for the 1EdTech resolver
(PR #57); Rung 8.2 hardened this signer (PR #58); Rung 8.3 shipped the
context-v0 term update, the served key-epoch status list, and the final-shape
re-sign + re-bake. What remains on the ladder: productionizing the signer as
the issuer service, and `tools/flip-status-bit.ts` + the status-flip runbook.
