// Rung 8.3 follow-up (ADV-2) · Signed-artifact expansion pin — the PERMANENT
// gate that no future context PR can change how the committed SIGNED artifacts
// expand.
//
// eddsa-rdfc-2022 signs the SHA-256 of the RDFC-1.0 canonical RDF
// dataset. If a context edit changes the canonical dataset a signed artifact
// expands to, the committed proof is cryptographically dead even though the
// JSON bytes are untouched. `isAdditiveSuperset` narrows what the transitional
// signing gate accepts, but the durable guarantee is this test: expand each
// committed signed artifact under the COMMITTED context/v1.jsonld and pin the
// sha256 of the canonical N-Quads. A context PR that alters signed-artifact
// expansion fails here, loudly, before merge.
//
// These pins change ONLY on a legitimate re-sign of the artifact they cover
// (a re-sign changes the signed document, hence its dataset) — update them in
// the same commit as the re-signed artifact, never for a context-only PR.
//
// NOT in the hermetic `*.test.ts` glob: this test needs the spike's jsonld
// dependency (npm ci) and fetches the version-pinned, immutable W3C/OB3
// contexts over the network (disk-cached under out/ctx-cache). The Andamio
// context is served from the COMMITTED file via a loader override — the live
// host is never consulted, so the gate is deploy-state-independent. CI runs it
// in the dedicated `expansion-pin` job.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// @ts-ignore — no bundled types
import jsonld from "jsonld";

import { makeDocumentLoader, ANDAMIO_CONTEXT_URL } from "./document-loader.ts";
import { loadKeyRegistry } from "../keys/registry.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");
const REPO_CONTEXT_FILE = path.join(REPO, "context", "v1.jsonld");

// One canonical-dataset pin per served status list, keyed by its statusListFile
// (keys/registry.json). "PENDING-REAL-SIGN" marks a list whose signed artifact is
// not produced yet: red until the real sign run, then the pin is set from the
// committed file in the same commit. A list's pin changes on every re-sign,
// since proof.created and proofValue are inside the canonical dataset.
const STATUS_LIST_CANONICAL_SHA256: Readonly<Record<string, string>> = {
  "status/key-epoch-2026-07.json": "d80c2a3b85bd67aa1f0daa5dbcca568c83a77d308152919cc1f9cd571196e6d0",
  "status/key-epoch-2026-12.json": "e72f07c25b082e10a60f93b6ec9ef8cb2a73d3222b60157d914d5a7c3202aa55",
};

const SIGNED_ARTIFACTS: Record<string, { file: string; canonicalSha256: string }> = {
  "signed-credential.json": {
    file: path.join(HERE, "signed-credential.json"),
    canonicalSha256: "181d2f4e0b93675fa173e551c2f6d9ac6f680674d86e209f26df5bbcfe67535a",
  },
};

const REGISTRY_LISTS = loadKeyRegistry().map((k) => k.statusListFile);
for (const statusListFile of REGISTRY_LISTS) {
  SIGNED_ARTIFACTS[statusListFile] = {
    file: path.join(REPO, statusListFile),
    canonicalSha256: STATUS_LIST_CANONICAL_SHA256[statusListFile] ?? "NO-PIN",
  };
}

test("status lists: every registry list has a canonical pin and every pin is a registry list", () => {
  assert.deepEqual(
    { unpinned: REGISTRY_LISTS.filter((f) => !(f in STATUS_LIST_CANONICAL_SHA256)), orphaned: Object.keys(STATUS_LIST_CANONICAL_SHA256).filter((f) => !REGISTRY_LISTS.includes(f)) },
    { unpinned: [], orphaned: [] },
  );
});

async function canonicalDatasetSha256(file: string): Promise<string> {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  // The COMMITTED context stands in for its production URL; everything else
  // resolves through the closed, allowlisted loader.
  const committedContext = JSON.parse(readFileSync(REPO_CONTEXT_FILE, "utf8"));
  const documentLoader = makeDocumentLoader({
    [ANDAMIO_CONTEXT_URL]: committedContext,
  });
  const nquads: string = await jsonld.canonize(doc, {
    algorithm: "RDFC-1.0",
    format: "application/n-quads",
    documentLoader,
    // Safe mode: a term that fails to expand is a loud error, never a silently
    // dropped triple — same posture as the signing pipeline.
    safe: true,
  });
  return createHash("sha256").update(nquads, "utf8").digest("hex");
}

// Class artifacts: coverage comes from the directory, pin values from the
// committed map. Every file in class-artifacts/ must have a pin and every pin a
// file, so a newly signed artifact cannot land unpinned. The values are never
// computed here: a pin derived at test time would re-baseline on every run and
// catch nothing.
const CLASS_ARTIFACT_DIR = path.join(HERE, "class-artifacts");
const CLASS_ARTIFACT_PINS_FILE = path.join(HERE, "class-artifact-pins.json");
const CLASS_ARTIFACT_PINS: Record<string, string> = JSON.parse(
  readFileSync(CLASS_ARTIFACT_PINS_FILE, "utf8"),
);
const classArtifactFiles = readdirSync(CLASS_ARTIFACT_DIR).filter((f) => f.endsWith(".json")).sort();

test("class-artifacts/: every artifact is pinned and every pin has an artifact", async () => {
  const unpinned = classArtifactFiles.filter((f) => !(f in CLASS_ARTIFACT_PINS));
  const orphaned = Object.keys(CLASS_ARTIFACT_PINS).filter((f) => !classArtifactFiles.includes(f));
  const unpinnedWithHashes = await Promise.all(
    unpinned.map(async (f) => `  "${f}": "${await canonicalDatasetSha256(path.join(CLASS_ARTIFACT_DIR, f))}"`),
  );
  assert.deepEqual(
    { unpinned, orphaned },
    { unpinned: [], orphaned: [] },
    (unpinned.length
      ? "unpinned class artifacts — add their pins to class-artifact-pins.json in the same commit " +
        "as the signed artifact, after checking the artifact is the one you just signed:\n" +
        unpinnedWithHashes.join(",\n") + "\n"
      : "") +
      (orphaned.length ? `pins with no artifact (remove them): ${orphaned.join(", ")}` : ""),
  );
});

for (const file of classArtifactFiles) {
  if (!(file in CLASS_ARTIFACT_PINS)) continue; // reported by the coverage test above
  SIGNED_ARTIFACTS[`class-artifacts/${file}`] = {
    file: path.join(CLASS_ARTIFACT_DIR, file),
    canonicalSha256: CLASS_ARTIFACT_PINS[file],
  };
}

for (const [name, { file, canonicalSha256 }] of Object.entries(SIGNED_ARTIFACTS)) {
  test(`${name}: canonical RDF dataset under the COMMITTED context matches the pin`, async () => {
    assert.equal(
      await canonicalDatasetSha256(file),
      canonicalSha256,
      `${name} no longer expands to the dataset its proof was computed over — ` +
        "either a context change altered signed-artifact expansion (revert it) " +
        "or the artifact was legitimately re-signed (update the pin in the same commit)",
    );
  });
}
