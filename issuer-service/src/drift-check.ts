// Startup drift check — the fail-closed boot gate, so drift between the
// signing key and the published did.json is a startup failure, never a
// silently broken signature. The service REFUSES to open its listener unless
// the signing identity it is configured with is provably the identity the world
// resolves:
//
//   1. ACTIVE KEY IS FROM THE REGISTRY: the signing key is the keys/registry.json
//      entry for KMS_KEY_VERSION_NAME (the loader refuses unknown names before
//      this check runs), so its fragment, status-list URL and bit are the
//      registry's, never a second copy.
//   2. LIVE did.json CARRIES THE ACTIVE KEY: fetch the live
//      https://credentials.andamio.io/.well-known/did.json with bounded
//      retry (5 attempts, exponential backoff, ~50s total). The active
//      verificationMethod fragment must be present with a publicKeyMultibase
//      byte-equal to the SIGNER'S OWN public key (KMS getPublicKey in
//      production). Present-but-mismatched => genuine drift => REFUSE TO
//      START, fail loud.
//   3. UNREACHABLE-HOST FALLBACK: if the live fetch fails after all retries,
//      the BUNDLED did.json (the repo's committed .well-known/did.json, baked
//      into this image by the same repo state that deploys the static host)
//      is the authoritative reference for this boot — drift is not silently
//      accepted, the reference is the lockstep CI artifact. A loud warning is
//      logged so operators see the unreachable-static-host condition.
//      FALLBACK IS FOR UNREACHABILITY ONLY (tier-2 review F3): a network
//      error or 5xx means the host cannot answer; an HTTP 4xx means the host
//      ANSWERED and the artifact is not being served — that is drift (a
//      botched static deploy would 404 did:web resolution for every verifier
//      while this service happily signed). 4xx => DriftError, refuse to boot,
//      no retry, no fallback.
//   4. COMMITTED-CONTEXT LIVENESS: the live context/v1.jsonld must equal the
//      bundled committed context (signing under a drifted context produces
//      signatures third parties cannot reproduce). Same bounded retry, same
//      bundled fallback semantics, same 4xx-is-drift classification.
//   5. ACTIVE-KEY STATUS LIST: only the ACTIVE key's
//      status list is checked, never another key's. The live list must equal
//      the bundled copy in every field except `proof` (same retry / fallback /
//      4xx-is-drift classification). It must carry exactly one proof, naming a
//      verification method the did.json just verified publishes, so a re-signing
//      by an unpublished key cannot change what boots (retired keys stay
//      published, so their re-signings pass). The active key's own bit must be 0
//      (fresh): a suspended signing key must never boot a signer.
//      The proof must also verify cryptographically against that did.json.
//      Re-signing a list never blocks boot; changing any other field does.
//
// The check returns the VERIFIED did.json document, which becomes the closed
// document loader's boot-pinned did:web resolution for the life of the
// process.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DID_JSON_URL,
  ANDAMIO_CONTEXT_URL,
} from "./config.ts";
import { decodeStatusList, statusBitAt } from "./status-list.ts";
import { loadCommittedAndamioContext, makeDocumentLoader } from "./document-loader.ts";
import { verifyWith } from "./issue.ts";
import { emit, type LogFn } from "./log.ts";
import {
  statusListUrl,
  verificationMethodId,
  type KeyEntry,
} from "../../keys/registry.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Dockerfile bakes the repo's committed .well-known/did.json at the same
// relative location as in the repo checkout.
const BUNDLED_DID_FILE = path.join(HERE, "..", "..", ".well-known", "did.json");
// The repo root, where the registry's status-list files live (the same bytes
// the static host serves).
const REPO_ROOT = path.join(HERE, "..", "..");

export const RETRY_DELAYS_MS = [200, 1_000, 5_000, 15_000, 30_000];

export class DriftError extends Error {}

/** Deterministic JSON: object keys sorted at every depth, so two equal documents
 *  compare equal whatever order a server serialized them in. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const keys = Object.keys(v as object).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Everything in a status list except its proof must match the bundled copy. */
function sameListIgnoringProof(live: any, bundled: any): boolean {
  const strip = ({ proof: _proof, ...rest }: any) => rest;
  return canonicalJson(strip(live)) === canonicalJson(strip(bundled));
}

/** The list carries exactly one proof, and it names a verification method the
 *  did.json publishes. One proof, because the cryptographic check passes when any
 *  one proof of a set verifies: an extra proof would never be checked. */
function assertProofKeysPublished(list: any, didDoc: any, url: string): void {
  const proofs = Array.isArray(list?.proof) ? list.proof : list?.proof ? [list.proof] : [];
  if (proofs.length === 0) {
    throw new DriftError(`status list ${url} carries no proof — refusing to serve signing endpoints`);
  }
  if (proofs.length > 1) {
    throw new DriftError(`status list ${url} carries ${proofs.length} proofs, expected exactly one — refusing to serve signing endpoints`);
  }
  const published = new Set((didDoc?.verificationMethod ?? []).map((m: any) => m.id));
  for (const p of proofs) {
    if (!published.has(p?.verificationMethod)) {
      throw new DriftError(
        `status list ${url} proof verificationMethod ${p?.verificationMethod} is not published in the verified did.json — refusing to serve signing endpoints`,
      );
    }
  }
}

export interface DriftCheckDeps {
  /** The active signing key: its registry entry (fragment, status list, bit). */
  key: KeyEntry;
  /** The signer's own public key, multibase — KMS getPublicKey in production,
   *  the ephemeral key in ephemeral mode. */
  getOwnPublicKeyMultibase(): Promise<string>;
  fetchImpl?: typeof fetch;
  /** Test seam: override the retry schedule. */
  retryDelaysMs?: number[];
  /** Test seams for the bundled reference artifacts. */
  bundledDidDocument?: any;
  bundledAndamioContext?: any;
  bundledStatusListCredential?: any;
  log?: LogFn;
}

// Fetch classification (tier-2 review F3):
//   2xx            -> parsed JSON (mismatch handling is the caller's).
//   4xx            -> DriftError, immediately: the host ANSWERED and is not
//                     serving the lockstep artifact. That is a broken static
//                     deploy, not unreachability — never retried, never
//                     masked by the bundled fallback.
//   5xx / network  -> the host cannot answer; retry on the bounded schedule,
//                     then null (caller falls back to the bundled artifact
//                     with a loud warning).
async function fetchJsonWithRetry(
  url: string,
  fetchImpl: typeof fetch,
  delays: number[],
  log: LogFn,
): Promise<any | null> {
  for (let i = 0; i <= delays.length; i++) {
    try {
      const res = await fetchImpl(url, {
        headers: { accept: "application/ld+json, application/json" },
      });
      if (res.status >= 400 && res.status < 500) {
        throw new DriftError(
          `startup drift check: GET ${url} -> HTTP ${res.status} — the static host is answering but NOT serving this lockstep artifact (a verifier resolving it gets the same ${res.status}). Refusing to start.`,
        );
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (e instanceof DriftError) throw e;
      if (i === delays.length) {
        log("ERROR", `startup drift check: GET ${url} failed after ${i + 1} attempts: ${(e as Error).message}`);
        return null;
      }
      log("WARNING", `startup drift check: GET ${url} attempt ${i + 1} failed (${(e as Error).message}); retrying in ${delays[i]}ms`);
      await new Promise((r) => setTimeout(r, delays[i]));
    }
  }
  return null;
}

function assertKeyPinned(didDoc: any, vmId: string, ownMultibase: string, source: string): void {
  const vm = (didDoc?.verificationMethod ?? []).find((m: any) => m.id === vmId);
  if (!vm) {
    throw new DriftError(
      `${source} did.json has no verificationMethod ${vmId} — refusing to serve signing endpoints`,
    );
  }
  if (vm.publicKeyMultibase !== ownMultibase) {
    throw new DriftError(
      `signer public key ${ownMultibase} != ${source} did.json pin ${vm.publicKeyMultibase} for ${vmId} — refusing to serve signing endpoints (genuine drift: fail closed)`,
    );
  }
}

/** Runs all startup checks; returns the verified did.json to pin for the
 *  life of the process. Throws DriftError on any mismatch (fail closed). */
export async function runStartupDriftCheck(deps: DriftCheckDeps): Promise<{
  didDocument: any;
  didSource: "live" | "bundled";
}> {
  const log: LogFn = deps.log ?? emit;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  const { key } = deps;
  const vmId = verificationMethodId(key);
  const STATUS_LIST_URL = statusListUrl(key);

  const ownMultibase = await deps.getOwnPublicKeyMultibase();

  // 2/3. Live did.json (bounded retry), bundled fallback when unreachable.
  const liveDid = await fetchJsonWithRetry(DID_JSON_URL, fetchImpl, delays, log);
  let didDocument: any;
  let didSource: "live" | "bundled";
  if (liveDid !== null) {
    assertKeyPinned(liveDid, vmId, ownMultibase, "live");
    didDocument = liveDid;
    didSource = "live";
  } else {
    didDocument =
      deps.bundledDidDocument ?? JSON.parse(readFileSync(BUNDLED_DID_FILE, "utf8"));
    assertKeyPinned(didDocument, vmId, ownMultibase, "bundled");
    didSource = "bundled";
    log(
      "WARNING",
      `startup drift check WARNING: live ${DID_JSON_URL} unreachable — starting against the BUNDLED did.json (lockstep CI artifact). Investigate the static host.`,
    );
  }

  // 4. Committed-context liveness: the live context must equal the bundled
  // committed bytes; unreachable falls back to the bundled copy (which the
  // closed loader serves regardless — this check exists to make live drift a
  // loud boot failure instead of an unreproducible-signature incident).
  const committedCtx = deps.bundledAndamioContext ?? loadCommittedAndamioContext();
  const liveCtx = await fetchJsonWithRetry(ANDAMIO_CONTEXT_URL, fetchImpl, delays, log);
  if (liveCtx !== null) {
    if (canonicalJson(liveCtx) !== canonicalJson(committedCtx)) {
      throw new DriftError(
        `live ${ANDAMIO_CONTEXT_URL} drifted from the bundled committed context/v1.jsonld — refusing to start (signatures would not be third-party reproducible)`,
      );
    }
  } else {
    log(
      "WARNING",
      `startup drift check WARNING: live ${ANDAMIO_CONTEXT_URL} unreachable — canonicalizing against the bundled committed context (the bytes the static host deploys).`,
    );
  }

  // 5. Active-key status list: only this key's list is
  // checked. Live must equal the bundled copy except for its proof, its proof
  // must name a published verification method, and the ACTIVE key's own bit
  // must read 0 (fresh) — booting a signer whose key epoch is suspended would
  // emit credentials that every status-honoring verifier immediately reports
  // suspended.
  const bundledStatus =
    deps.bundledStatusListCredential ?? JSON.parse(readFileSync(path.join(REPO_ROOT, key.statusListFile), "utf8"));
  const liveStatus = await fetchJsonWithRetry(STATUS_LIST_URL, fetchImpl, delays, log);
  let statusReference: any;
  if (liveStatus !== null) {
    if (!sameListIgnoringProof(liveStatus, bundledStatus)) {
      throw new DriftError(
        `live ${STATUS_LIST_URL} drifted from the bundled committed status list (outside its proof) — refusing to serve signing endpoints (the emitted credentialStatus would point at a list this build does not know)`,
      );
    }
    statusReference = liveStatus;
  } else {
    statusReference = bundledStatus;
    log(
      "WARNING",
      `startup drift check WARNING: live ${STATUS_LIST_URL} unreachable — checking active-key freshness against the BUNDLED committed status list (lockstep CI artifact). Investigate the static host.`,
    );
  }
  assertProofKeysPublished(statusReference, didDocument, STATUS_LIST_URL);
  const encodedList = statusReference?.credentialSubject?.encodedList;
  if (typeof encodedList !== "string") {
    throw new DriftError(
      `status list ${STATUS_LIST_URL} carries no credentialSubject.encodedList — refusing to serve signing endpoints`,
    );
  }
  if (statusBitAt(decodeStatusList(encodedList), key.statusListBit) !== 0) {
    throw new DriftError(
      `active key ${key.fragment} is SUSPENDED (status bit ${key.statusListBit} = 1 in ${STATUS_LIST_URL}) — refusing to serve signing endpoints (see the operator's key-compromise runbook)`,
    );
  }

  // 6. The reference list's proof must cryptographically verify against the
  // verified did.json. Naming a published key is not enough: the list must be
  // genuinely signed by that key's private half.
  try {
    await verifyWith(statusReference, makeDocumentLoader({ didDocument }), async () => ({ verified: true }));
  } catch (e) {
    throw new DriftError(
      `status list ${STATUS_LIST_URL} proof does not verify against the verified did.json (${(e as Error).message}) — refusing to serve signing endpoints`,
    );
  }

  return { didDocument, didSource };
}
