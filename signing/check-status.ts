// Rung 8.3 · BitstringStatusListEntry check for the loopback verifier.
//
// @digitalbazaar/vc refuses to verify a credential that carries
// `credentialStatus` unless a `checkStatus` function is supplied — so the
// subject credential (which now emits its key-epoch BitstringStatusListEntry)
// needs this hook in every loopback verify.
//
// STATUS-LIST SOURCE — the documented pre-deploy override:
//   - "committed" (default until the deploy ships): the status list URL
//     (https://credentials.andamio.io/status/key-epoch-2026-07.json) is NOT
//     live yet — this PR is what puts the file on the static host. Fetching it
//     would 404. The check instead reads the COMMITTED status/ file — the
//     exact bytes the deploy will serve. The live re-check happens post-tag
//     (deploy checklist in the PR body): flip to "live" and re-run.
//   - "live": fetch the status list from its production URL (the post-deploy
//     posture; no disk involved).
//
// Scope note (same boundary as the rung-1 spike): this check verifies the
// STATUS BIT, not the status list credential's own proof — that artifact's
// signature is verified at signing time (sign-status-list.ts post-sign
// verify) and independently by spruce (transcripts/rung83-spruce-status-list.txt).
// Chain remains authoritative for per-credential state; a set bit means only
// "signing key version not fresh".
//
// Dependency-free (node builtins via status-list.ts) so hermetic tests can
// import it without npm install.

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decodeStatusList, statusBitAt } from "./status-list.ts";
import { statusListUrl, type KeyEntry } from "../keys/registry.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, "..");

export type StatusListSource = "committed" | "live";

async function loadStatusListCredential(key: KeyEntry, source: StatusListSource): Promise<any> {
  const url = statusListUrl(key);
  if (source === "live") {
    const res = await fetch(url, {
      headers: { accept: "application/ld+json, application/json" },
    });
    if (!res.ok) throw new Error(`status list fetch ${url} -> HTTP ${res.status}`);
    return res.json();
  }
  console.log(
    `checkStatus: using COMMITTED ${key.statusListFile} for ${url} (pre-deploy override; live re-check happens post-tag)`,
  );
  return JSON.parse(await fs.readFile(path.join(REPO_ROOT, key.statusListFile), "utf8"));
}

/** checkStatus hook for @digitalbazaar/vc verifyCredential, for one signing key. */
export function makeCheckStatus(key: KeyEntry, source: StatusListSource = "committed") {
  const STATUS_LIST_URL = statusListUrl(key);
  return async function checkStatus({ credential }: { credential: any }) {
    const status = credential.credentialStatus;
    if (!status) return { verified: true };
    try {
      if (status.type !== "BitstringStatusListEntry") {
        throw new Error(`unsupported credentialStatus type: ${status.type}`);
      }
      if (status.statusListCredential !== STATUS_LIST_URL) {
        throw new Error(
          `credentialStatus points at ${status.statusListCredential}, expected ${STATUS_LIST_URL}`,
        );
      }
      const listCred = await loadStatusListCredential(key, source);
      const subject = listCred.credentialSubject ?? {};
      if (subject.statusPurpose !== status.statusPurpose) {
        throw new Error(
          `statusPurpose mismatch: entry says ${status.statusPurpose}, list says ${subject.statusPurpose}`,
        );
      }
      const bits = decodeStatusList(subject.encodedList);
      const index = Number.parseInt(status.statusListIndex, 10);
      if (!Number.isInteger(index)) {
        // parseInt on a malformed statusListIndex yields NaN, which passes a
        // </>= range guard (NaN comparisons are all false) and would silently
        // read bit 0 — refuse loudly instead.
        throw new Error(
          `statusListIndex is not an integer: ${JSON.stringify(status.statusListIndex)}`,
        );
      }
      if (index !== key.statusListBit) {
        throw new Error(
          `statusListIndex ${index} is not ${key.fragment}'s bit ${key.statusListBit} in keys/registry.json`,
        );
      }
      if (statusBitAt(bits, index) === 1) {
        throw new Error(
          `credential SUSPENDED at statusListIndex ${index} (signing key version not fresh — chain remains authoritative)`,
        );
      }
      return { verified: true };
    } catch (e) {
      return { verified: false, error: e as Error };
    }
  };
}
