// BitstringStatusListEntry emission for the signing key (key-epoch suspension:
// one bit per signing key). Ported from spike/signer-spike/status-list.ts
// (Rung 8.3). The service needs only the ENTRY side (emission + bit reading for
// the post-sign status check); the list BUILDER lives in signing/, since the
// served list is produced by the CODEOWNERS-gated signing path, never by this
// service at runtime.
//
// The entry is derived from the signing key's keys/registry.json entry (the one
// KMS_KEY_VERSION_NAME names, resolved in config.ts): its status-list URL and
// the bit that key owns in that list. No per-credential state exists.

import { gunzipSync } from "node:zlib";

import { statusListUrl, type KeyEntry } from "../../keys/registry.ts";

/** Inverse of the spike's encodeStatusList — used by the post-sign status check. */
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
  if (!Number.isInteger(index)) {
    throw new Error(`status-list index is not an integer: ${index}`);
  }
  if (index < 0 || index >= bits.length * 8) {
    throw new Error(`status-list index out of range: ${index}`);
  }
  return ((bits[index >>> 3] >>> (7 - (index & 0b111))) & 1) as 0 | 1;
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
