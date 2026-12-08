// Rung 8.3 · BitstringStatusList builder: key-epoch suspension list, sized to
// the W3C BitstringStatusList minimum.
//
// Builds the UNSIGNED key-epoch status list credential for a covered key. The
// list's URL, bit and epoch come from keys/registry.json (the same registry
// the issuer reads), never from a constant here. Semantics:
//
//   - `statusPurpose: "suspension"` — the W3C-standard purpose for
//     reversible/temporary invalidity; the closest fit for what a flipped bit
//     means here ("Andamio's off-chain attestation is no longer fresh — check
//     the chain"). Flip purpose is limited to compromised-key events.
//   - ONE BIT PER SIGNING KEY VERSION, not per credential. Each key owns the
//     bit the registry gives it in its status list; the other positions are
//     reserved zero. Flipping a bit suspends every credential signed under
//     that key version at once — the right shape for a key-compromise event.
//     No per-credential state exists anywhere.
//   - 131,072 bits (16 KiB) — the W3C Bitstring Status List minimum length,
//     which exists for herd privacy; ~150 bytes gzipped.
//   - `encodedList` is MULTIBASE base64url-no-pad ("u" prefix) over the
//     GZIP-compressed bitstring, per the W3C spec ("The encodedList property
//     of the credential subject MUST be a Multibase-encoded base64url (with
//     no padding)"). The rung-1 throwaway fixture omitted the multibase
//     prefix; this module is spec-correct.
//   - The GZIP member is emitted with mtime=0 (node:zlib default), so the
//     encoding is deterministic PER PLATFORM (the gzip header's OS byte
//     varies across OSes — the committed artifact carries the macOS byte,
//     Linux CI produces another). The committed-artifact invariant therefore
//     compares the DECODED bitstring bit-for-bit, and re-sign byte-stability
//     is unaffected: resign runs re-sign the COMMITTED document, never a
//     rebuilt encoding.
//
// Dependency-free on purpose (node built-ins only): status-list.test.ts runs in
// the hermetic CI job with no npm install. Signing happens in sign-status-list.ts,
// which feeds this builder through the hardened signer seam.

import { gzipSync, gunzipSync } from "node:zlib";

import { statusListUrl, type KeyEntry } from "../keys/registry.ts";

export const STATUS_LIST_BIT_LENGTH = 131_072;

// Rung 8.6 · The committed source of truth for which key-version bits are
// currently SET (suspended) in the key-epoch list. Empty = every key version
// fresh. Keyed by status-list file (as in keys/registry.json): each signing key
// has its own list, so a suspension applies only to the list that names it. A
// list with no entry has no suspended positions. Changed ONLY through the
// key-compromise kill-switch (tools/flip-status-bit.ts + the key-compromise
// runbook in the private `andamio-ops` repo): the flip PR moves this constant,
// the re-signed status/ artifact, and the sha pin in status-list.test.ts
// together, and CI enforces their coherence — the served list can never
// silently disagree with the declared suspension state.
export type SuspendedState = Readonly<Record<string, readonly number[]>>;

export const SUSPENDED_KEY_VERSION_POSITIONS: SuspendedState = {};

/** The suspended positions the state declares for one status-list file. */
export function suspendedPositionsFor(statusListFile: string, state: SuspendedState = SUSPENDED_KEY_VERSION_POSITIONS): readonly number[] {
  return state[statusListFile] ?? [];
}

/** Multibase base64url-no-pad ("u" prefix), per W3C Bitstring Status List. */
export function multibaseB64UrlNoPad(bytes: Uint8Array): string {
  return "u" + Buffer.from(bytes).toString("base64url");
}

/** GZIP + multibase-base64url the bitstring, per the spec's Bitstring
 *  Generation Algorithm. node:zlib writes mtime=0, so this is deterministic. */
export function encodeStatusList(bits: Uint8Array): string {
  return multibaseB64UrlNoPad(gzipSync(bits));
}

/** The encodedList to commit for a list: the committed file's own string when
 *  its bitstring equals the freshly built one, else the freshly built string.
 *  The gzip header's OS byte differs by platform (the committed files were
 *  written on macOS, Linux builds another byte), and encodedList is inside the
 *  signed document, so a re-sign must carry the committed bytes forward or the
 *  unsigned content changes. A changed bitstring (a kill-switch flip) takes the
 *  fresh encoding. */
export function reusableEncodedList(committed: any | undefined, built: string): string {
  const committedEncoded: unknown = committed?.credentialSubject?.encodedList;
  if (typeof committedEncoded !== "string") return built;
  const same = Buffer.compare(
    Buffer.from(decodeStatusList(committedEncoded)),
    Buffer.from(decodeStatusList(built)),
  ) === 0;
  return same ? committedEncoded : built;
}

/** Inverse of encodeStatusList — used by the loopback status check. */
export function decodeStatusList(encodedList: string): Uint8Array {
  if (!encodedList.startsWith("u")) {
    throw new Error(
      `encodedList is not multibase base64url-no-pad (missing "u" prefix): ${encodedList.slice(0, 8)}…`,
    );
  }
  return new Uint8Array(gunzipSync(Buffer.from(encodedList.slice(1), "base64url")));
}

/** Read one bit. W3C: bit position 0 is the MOST-significant bit of byte 0. */
export function statusBitAt(bits: Uint8Array, index: number): 0 | 1 {
  // Number.isInteger refuses NaN and fractions — a NaN from a malformed
  // statusListIndex would sail through the range comparisons below (every
  // NaN comparison is false) and silently read bit 0.
  if (!Number.isInteger(index)) {
    throw new Error(`status-list index is not an integer: ${index}`);
  }
  if (index < 0 || index >= bits.length * 8) {
    throw new Error(`status-list index out of range: ${index}`);
  }
  return ((bits[index >>> 3] >>> (7 - (index & 0b111))) & 1) as 0 | 1;
}

export interface StatusListOpts {
  /** Bit positions to set (suspended) in THIS key's list, replacing the declared
   *  ones. Tests and the flip tool use it; the default build does not. */
  flippedKeyVersionPositions?: readonly number[];
  /** Suspension state to read instead of the committed one. */
  suspended?: SuspendedState;
}

/** The unsigned BitstringStatusListCredential for a key's registry list. All
 *  Bitstring terms are defined by the W3C VC 2.0 base context, so no Andamio
 *  context is needed. */
export function buildStatusListCredential(issuerDid: string, key: KeyEntry, opts: StatusListOpts = {}) {
  const url = statusListUrl(key);
  const bytes = new Uint8Array(STATUS_LIST_BIT_LENGTH / 8);
  const positions = opts.flippedKeyVersionPositions
    ?? suspendedPositionsFor(key.statusListFile, opts.suspended);
  for (const pos of positions) {
    if (pos < 0 || pos >= STATUS_LIST_BIT_LENGTH) {
      throw new Error(`status-list position out of range: ${pos}`);
    }
    bytes[pos >>> 3] |= 0b1000_0000 >>> (pos & 0b111);
  }

  return {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    id: url,
    type: ["VerifiableCredential", "BitstringStatusListCredential"],
    issuer: issuerDid,
    // The COVERED key's epoch start: a list's validFrom dates the key whose bit
    // it carries, not the key that signs it (the proof's `created` does that).
    validFrom: key.epochStart,
    credentialSubject: {
      id: `${url}#list`,
      type: "BitstringStatusList",
      statusPurpose: "suspension",
      encodedList: encodeStatusList(bytes),
    },
  };
}

/** The credentialStatus entry a subject credential carries for a signing key:
 *  statusListIndex = the key's bit in its registry-listed status list. */
export function statusListEntry(key: KeyEntry) {
  const url = statusListUrl(key);
  return {
    id: `${url}#${key.statusListBit}`,
    type: "BitstringStatusListEntry",
    statusPurpose: "suspension",
    statusListIndex: String(key.statusListBit),
    statusListCredential: url,
  };
}
