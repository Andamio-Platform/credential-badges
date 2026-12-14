// Startup drift-check tests — the fail-closed boot gate. Hermetic: injected
// fetch, injected key material. The live-did fixture is the REAL production
// did.json recorded 2026-07-21.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { runStartupDriftCheck, DriftError } from "../src/drift-check.ts";
import { loadCommittedAndamioContext } from "../src/document-loader.ts";
import { decodeStatusList } from "../src/status-list.ts";
import { loadKeyRegistry } from "../../keys/registry.ts";
import { issueWith } from "../src/issue.ts";
import { makeDocumentLoader } from "../src/document-loader.ts";
import { makeEphemeralSigner } from "../src/signer.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The live did.json is the committed one. The suite pins key-2026-07, which
// signed the committed status list; withdrawing that key means re-pinning here.
const LIVE_DID = JSON.parse(readFileSync(path.join(HERE, "..", "..", ".well-known", "did.json"), "utf8"));
const VM_ID = "did:web:credentials.andamio.io#key-2026-07";
// The active key comes from the registry, the same entry the issuer boots with.
const KEY = loadKeyRegistry()[0];
const LIVE_MULTIBASE: string = LIVE_DID.verificationMethod[0].publicKeyMultibase;
const COMMITTED_CTX = loadCommittedAndamioContext();
const COMMITTED_STATUS = JSON.parse(
  readFileSync(path.join(HERE, "..", "..", "status", "key-epoch-2026-07.json"), "utf8"),
);

/** The committed status list with the active key's bit (position 0) FLIPPED
 *  to suspended — same list length, MSB-first bit order. */
function suspendedStatusList(): any {
  const bits = decodeStatusList(COMMITTED_STATUS.credentialSubject.encodedList);
  bits[0] |= 0b1000_0000; // W3C: bit position 0 = MSB of byte 0
  const flipped = structuredClone(COMMITTED_STATUS);
  flipped.credentialSubject.encodedList =
    "u" + gzipSync(bits).toString("base64url");
  return flipped;
}

// Map values: a plain object is served as 200 JSON; a number is served as a
// bodyless HTTP status (for 4xx/5xx classification tests).
function fetchServing(map: Record<string, any>): typeof fetch {
  return (async (input: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url in map) {
      const v = map[url];
      if (typeof v === "number") return new Response(`HTTP ${v}`, { status: v });
      return new Response(JSON.stringify(v), { status: 200 });
    }
    throw new Error(`drift-check test fetch: unmocked ${url}`);
  }) as typeof fetch;
}

const DID_URL = "https://credentials.andamio.io/.well-known/did.json";
const CTX_URL = "https://credentials.andamio.io/context/v1.jsonld";
const STATUS_URL = "https://credentials.andamio.io/status/key-epoch-2026-07.json";

const LIVE_URLS = {
  [DID_URL]: LIVE_DID,
  [CTX_URL]: COMMITTED_CTX,
  [STATUS_URL]: COMMITTED_STATUS,
};

test("passes when the signer's public key matches the live did.json pin", async () => {
  const { didDocument, didSource } = await runStartupDriftCheck({
    key: KEY,
    getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
    fetchImpl: fetchServing(LIVE_URLS),
    retryDelaysMs: [],
    log: () => {},
  });
  assert.equal(didSource, "live");
  assert.equal(didDocument.id, "did:web:credentials.andamio.io");
});

test("REFUSES on public-key mismatch (genuine drift): a different key can never serve", async () => {
  const rogue = makeEphemeralSigner();
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => rogue.publicKeyMultibase,
      fetchImpl: fetchServing(LIVE_URLS),
      retryDelaysMs: [],
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /refusing to serve signing endpoints/.test(e.message),
  );
});

test("REFUSES when the active verificationMethod fragment is absent from did.json", async () => {
  const stripped = { ...LIVE_DID, verificationMethod: [] };
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, "https://credentials.andamio.io/.well-known/did.json": stripped }),
      retryDelaysMs: [],
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /no verificationMethod/.test(e.message),
  );
});

test("unreachable static host: falls back to the BUNDLED did.json (lockstep CI artifact), still key-checked", async () => {
  const failing = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  const { didSource } = await runStartupDriftCheck({
    key: KEY,
    getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
    fetchImpl: failing,
    retryDelaysMs: [],
    bundledDidDocument: LIVE_DID,
    bundledAndamioContext: COMMITTED_CTX,
    bundledStatusListCredential: COMMITTED_STATUS,
    log: () => {},
  });
  assert.equal(didSource, "bundled");
});

test("unreachable static host + mismatched bundled key STILL refuses (fail closed everywhere)", async () => {
  const rogue = makeEphemeralSigner();
  const failing = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => rogue.publicKeyMultibase,
      fetchImpl: failing,
      retryDelaysMs: [],
      bundledDidDocument: LIVE_DID,
      bundledAndamioContext: COMMITTED_CTX,
      bundledStatusListCredential: COMMITTED_STATUS,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError,
  );
});

test("REFUSES when the live Andamio context drifts from the committed bytes", async () => {
  const drifted = structuredClone(COMMITTED_CTX);
  drifted["@context"]._driftedTerm = "https://example.com/never";
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, "https://credentials.andamio.io/context/v1.jsonld": drifted }),
      retryDelaysMs: [],
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /drifted from the bundled committed context/.test(e.message),
  );
});

// --- F3: 4xx is DRIFT (a broken static deploy), never the bundled fallback ---

test("REFUSES on HTTP 404 for the live did.json: the host answering without the artifact is drift, not unreachability", async () => {
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, [DID_URL]: 404 }),
      retryDelaysMs: [],
      bundledDidDocument: LIVE_DID, // a valid bundled copy must NOT rescue a 404
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /HTTP 404/.test(e.message) && /Refusing to start/.test(e.message),
  );
});

test("REFUSES on HTTP 404 for the live context (same 4xx-is-drift classification)", async () => {
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, [CTX_URL]: 404 }),
      retryDelaysMs: [],
      bundledAndamioContext: COMMITTED_CTX,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /HTTP 404/.test(e.message),
  );
});

test("log lines carry a severity: retries and the bundled fallback are WARNING, a final failure is ERROR", async () => {
  const seen: Array<[string, string]> = [];
  const failing = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  await runStartupDriftCheck({
    key: KEY,
    getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
    fetchImpl: failing,
    retryDelaysMs: [0],
    bundledDidDocument: LIVE_DID,
    bundledAndamioContext: COMMITTED_CTX,
    bundledStatusListCredential: COMMITTED_STATUS,
    log: (sev, msg) => {
      seen.push([sev, msg]);
    },
  });
  const find = (re: RegExp) => seen.find(([, m]) => re.test(m));
  assert.equal(find(/attempt 1 failed/)?.[0], "WARNING");
  assert.equal(find(/failed after 2 attempts/)?.[0], "ERROR");
  assert.equal(find(/BUNDLED did\.json/)?.[0], "WARNING");
});

test("4xx is not retried: exactly one attempt is made before refusing", async () => {
  let attempts = 0;
  const counting = (async (input: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === DID_URL) {
      attempts += 1;
      return new Response("gone", { status: 404 });
    }
    return new Response(JSON.stringify((LIVE_URLS as any)[url]), { status: 200 });
  }) as typeof fetch;
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: counting,
      retryDelaysMs: [0, 0, 0],
      log: () => {},
    }),
    (e: any) => e instanceof DriftError,
  );
  assert.equal(attempts, 1, "a 4xx must refuse immediately, not burn the retry schedule");
});

test("5xx still retries then falls back to the bundled artifacts (unreachability semantics)", async () => {
  const { didSource } = await runStartupDriftCheck({
    key: KEY,
    getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
    fetchImpl: fetchServing({ [DID_URL]: 503, [CTX_URL]: 503, [STATUS_URL]: 503 }),
    retryDelaysMs: [0],
    bundledDidDocument: LIVE_DID,
    bundledAndamioContext: COMMITTED_CTX,
    bundledStatusListCredential: COMMITTED_STATUS,
    log: () => {},
  });
  assert.equal(didSource, "bundled");
});

// --- F2: the status list is the third lockstep boot-checked artifact ---

test("REFUSES on HTTP 404 for the live status list", async () => {
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, [STATUS_URL]: 404 }),
      retryDelaysMs: [],
      bundledStatusListCredential: COMMITTED_STATUS,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /HTTP 404/.test(e.message),
  );
});

test("REFUSES when the live status list drifts from the bundled committed copy", async () => {
  const drifted = structuredClone(COMMITTED_STATUS);
  drifted.validFrom = "2026-07-02T00:00:00Z";
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, [STATUS_URL]: drifted }),
      retryDelaysMs: [],
      bundledStatusListCredential: COMMITTED_STATUS,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /drifted from the bundled committed status list/.test(e.message),
  );
});

test("REFUSES when the active key version's own status bit reads SUSPENDED", async () => {
  const suspended = suspendedStatusList();
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      // Live and bundled agree (both suspended): the byte-compare passes,
      // the freshness check is what must refuse.
      fetchImpl: fetchServing({ ...LIVE_URLS, [STATUS_URL]: suspended }),
      retryDelaysMs: [],
      bundledStatusListCredential: suspended,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /SUSPENDED/.test(e.message),
  );
});

test("REFUSES a suspended bundled list even when the static host is unreachable (fallback path is freshness-checked too)", async () => {
  const failing = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: failing,
      retryDelaysMs: [],
      bundledDidDocument: LIVE_DID,
      bundledAndamioContext: COMMITTED_CTX,
      bundledStatusListCredential: suspendedStatusList(),
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /SUSPENDED/.test(e.message),
  );
});

// --- Active-key-only status check: the bundled/live comparison ignores the
// proof, and the proof must name a verification method the live did.json publishes.

/** The committed list with its proof rewritten (same content, different proof). */
function reproofedStatusList(verificationMethod: string, proofValue: string): any {
  const list = structuredClone(COMMITTED_STATUS);
  const proofs = Array.isArray(list.proof) ? list.proof : [list.proof];
  for (const p of proofs) {
    p.verificationMethod = verificationMethod;
    p.proofValue = proofValue;
  }
  return list;
}

/** A live did.json that also publishes a second, DIFFERENT key (an ephemeral one
 *  under the issuer's DID), and a list genuinely re-signed by that key. */
async function resignedByPublishedSecondKey(): Promise<{ liveDid: any; resigned: any }> {
  const second = makeEphemeralSigner("did:web:credentials.andamio.io");
  const liveDid = {
    ...LIVE_DID,
    verificationMethod: [...LIVE_DID.verificationMethod, second.didDocument.verificationMethod[0]],
    assertionMethod: [...LIVE_DID.assertionMethod, second.signer.id],
  };
  const { proof: _old, ...unsigned } = COMMITTED_STATUS;
  const created = "2026-07-01T00:00:00Z";
  // issueWith is the issuer's own signing path (the same one the status list
  // was produced with, under a different published key).
  const resigned = await issueWith(unsigned, second.signer, makeDocumentLoader({ didDocument: liveDid }), created);
  return { liveDid, resigned };
}

test("passes when the live list is a genuine re-sign by a DIFFERENT key the live did.json publishes", async () => {
  const { liveDid, resigned } = await resignedByPublishedSecondKey();
  const { didSource } = await runStartupDriftCheck({
    key: KEY,
    getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
    fetchImpl: fetchServing({ [DID_URL]: liveDid, [CTX_URL]: COMMITTED_CTX, [STATUS_URL]: resigned }),
    retryDelaysMs: [],
    bundledStatusListCredential: COMMITTED_STATUS,
    log: () => {},
  });
  assert.equal(didSource, "live");
});

test("REFUSES a live list whose proof value was tampered with (the proof must cryptographically verify)", async () => {
  const { liveDid, resigned } = await resignedByPublishedSecondKey();
  const tampered = structuredClone(resigned);
  const proofs = Array.isArray(tampered.proof) ? tampered.proof : [tampered.proof];
  const v = proofs[0].proofValue;
  proofs[0].proofValue = v.slice(0, -1) + (v.endsWith("A") ? "B" : "A");
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ [DID_URL]: liveDid, [CTX_URL]: COMMITTED_CTX, [STATUS_URL]: tampered }),
      retryDelaysMs: [],
      bundledStatusListCredential: COMMITTED_STATUS,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /proof does not verify/.test(e.message),
  );
});

test("REFUSES when the live list's proof names a verification method the live did.json does not publish", async () => {
  const unpublished = reproofedStatusList("did:web:credentials.andamio.io#key-retired", "z" + "1".repeat(20));
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, [STATUS_URL]: unpublished }),
      retryDelaysMs: [],
      bundledStatusListCredential: COMMITTED_STATUS,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /proof verificationMethod .*key-retired.*not published/.test(e.message),
  );
});

test("REFUSES a live list carrying a valid proof plus a second proof (exactly one proof)", async () => {
  const extra = structuredClone(COMMITTED_STATUS);
  const proofs = Array.isArray(extra.proof) ? extra.proof : [extra.proof];
  extra.proof = [proofs[0], { ...proofs[0], proofValue: "z" + "1".repeat(20) }];
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, [STATUS_URL]: extra }),
      retryDelaysMs: [],
      bundledStatusListCredential: COMMITTED_STATUS,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /2 proofs, expected exactly one/.test(e.message),
  );
});

test("REFUSES when the live list's encodedList differs from the bundled one (non-proof content is still compared)", async () => {
  const other = structuredClone(COMMITTED_STATUS);
  other.credentialSubject.encodedList = suspendedStatusList().credentialSubject.encodedList;
  await assert.rejects(
    runStartupDriftCheck({
      key: KEY,
      getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
      fetchImpl: fetchServing({ ...LIVE_URLS, [STATUS_URL]: other }),
      retryDelaysMs: [],
      bundledStatusListCredential: COMMITTED_STATUS,
      log: () => {},
    }),
    (e: any) => e instanceof DriftError && /drifted from the bundled committed status list/.test(e.message),
  );
});

test("the status list fetched at boot is the active key's own URL, derived from its registry entry", async () => {
  const seen: string[] = [];
  const recording = (async (input: any) => {
    const url = typeof input === "string" ? input : input.url;
    seen.push(url);
    return new Response(JSON.stringify((LIVE_URLS as any)[url]), { status: 200 });
  }) as typeof fetch;
  await runStartupDriftCheck({
    key: KEY,
    getOwnPublicKeyMultibase: async () => LIVE_MULTIBASE,
    fetchImpl: recording,
    retryDelaysMs: [],
    log: () => {},
  });
  assert.ok(seen.includes(STATUS_URL), `fetched ${seen.join(", ")}`);
  assert.equal(seen.filter((u) => u.includes("/status/")).length, 1, "no other status list is fetched");
});

test("the committed .well-known/did.json in this repo pins the same key as the recorded live did.json", async () => {
  // Lockstep sanity: the bundled fallback the image bakes (the repo's
  // committed did.json) must be the same key the live host serves.
  const { readFileSync } = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const committed = JSON.parse(
    readFileSync(path.join(here, "..", "..", ".well-known", "did.json"), "utf8"),
  );
  const vm = committed.verificationMethod.find((m: any) => m.id === VM_ID);
  assert.equal(vm.publicKeyMultibase, LIVE_MULTIBASE);
});
