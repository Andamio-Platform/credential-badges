// Rung 8.3 · Status-list builder invariants — hermetic (node builtins only,
// no network, no KMS, no npm install).
//
// Pins the key-epoch shape: 131,072-bit list (W3C minimum),
// statusPurpose "suspension", one bit per key version (the bit the registry
// gives the active key; today bit 0 of key-epoch-2026-07), that bit = 0 (not
// suspended), multibase-"u" base64url-no-pad GZIP encoding,
// and deterministic bytes (same bitstring -> same encodedList).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

import {
  STATUS_LIST_BIT_LENGTH,
  SUSPENDED_KEY_VERSION_POSITIONS,
  buildStatusListCredential,
  decodeStatusList,
  encodeStatusList,
  statusBitAt,
  statusListEntry,
} from "./status-list.ts";
import { KEY_VERSION_REGION_END, loadKeyRegistry, parseKeyRegistry, statusListUrl } from "../keys/registry.ts";

// The active key comes from the registry, never a constant here.
const KEY = loadKeyRegistry()[0];
const STATUS_LIST_URL = statusListUrl(KEY);
const ACTIVE_KEY_VERSION = KEY.fragment;
const ACTIVE_KEY_STATUS_INDEX = KEY.statusListBit;
const ISSUER_DID = "did:web:credentials.andamio.io";
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMMITTED_STATUS_FILE = join(REPO, "status", "key-epoch-2026-07.json");

test("registry: the active key owns its listed bit (today key-2026-07, bit 0)", () => {
  assert.equal(ACTIVE_KEY_VERSION, "key-2026-07");
  assert.equal(ACTIVE_KEY_STATUS_INDEX, 0);
  assert.equal(STATUS_LIST_URL, "https://credentials.andamio.io/status/key-epoch-2026-07.json");
});

test("suspension state: keyed by status-list file; each position a registered bit of THAT list, in the key-version region (Rung 8.6)", () => {
  // Each signing key has its own status list, so the committed kill-switch
  // state is one set of positions per list file. A list may only name bits
  // the registry gives it, inside the key-version region, sorted and unique.
  assert.ok(!Array.isArray(SUSPENDED_KEY_VERSION_POSITIONS), "keyed by status-list file, not one global list");
  const registry = loadKeyRegistry();
  for (const [file, positions] of Object.entries(SUSPENDED_KEY_VERSION_POSITIONS)) {
    const registered = new Set(registry.filter((k) => k.statusListFile === file).map((k) => k.statusListBit));
    for (const pos of positions) {
      assert.ok(registered.has(pos), `${file}: position ${pos} is not a registered bit of that list`);
      assert.ok(pos < KEY_VERSION_REGION_END, `${file}: position ${pos} outside the key-version region`);
    }
    assert.deepEqual([...positions], [...positions].sort((x, y) => x - y), `${file}: must be sorted`);
    assert.equal(new Set(positions).size, positions.length, `${file}: no duplicates`);
  }
});

test("a suspension recorded for one status list never appears in another list", () => {
  // Two registry entries in different files (two keys, two lists).
  const second = {
    ...KEY,
    kmsKeyVersionName: KEY.kmsKeyVersionName.replace("/cryptoKeyVersions/1", "/cryptoKeyVersions/2"),
    fragment: "key-2026-08",
    statusListFile: "status/key-epoch-2026-08.json",
  };
  const [a, b] = parseKeyRegistry({ keys: [KEY, second] });
  const suspended = { [a.statusListFile]: [a.statusListBit] };
  const bitsA = decodeStatusList(buildStatusListCredential(ISSUER_DID, a, { suspended }).credentialSubject.encodedList);
  const bitsB = decodeStatusList(buildStatusListCredential(ISSUER_DID, b, { suspended }).credentialSubject.encodedList);
  assert.equal(statusBitAt(bitsA, a.statusListBit), 1, "the suspended key's own list carries the bit");
  assert.ok(bitsB.every((byte) => byte === 0), "the other key's list is untouched");
});

/** The bitstring the committed state declares for one status list (MSB-first). */
function declaredBits(file: string = KEY.statusListFile): Uint8Array {
  const expected = new Uint8Array(STATUS_LIST_BIT_LENGTH / 8);
  for (const pos of SUSPENDED_KEY_VERSION_POSITIONS[file] ?? []) {
    expected[pos >>> 3] |= 0b1000_0000 >>> (pos & 0b111);
  }
  return expected;
}

test("unsigned credential: W3C shape, suspension purpose, default bits = declared kill-switch state", () => {
  const cred = buildStatusListCredential(ISSUER_DID, KEY);
  assert.deepEqual(cred["@context"], ["https://www.w3.org/ns/credentials/v2"]);
  assert.equal(cred.id, STATUS_LIST_URL);
  assert.deepEqual(cred.type, ["VerifiableCredential", "BitstringStatusListCredential"]);
  assert.equal(cred.issuer, ISSUER_DID);
  assert.equal(cred.credentialSubject.id, `${STATUS_LIST_URL}#list`);
  assert.equal(cred.credentialSubject.type, "BitstringStatusList");
  assert.equal(cred.credentialSubject.statusPurpose, "suspension");

  // The default build emits exactly what SUSPENDED_KEY_VERSION_POSITIONS
  // declares (today: empty — all 131,072 bits zero). After a kill-switch flip
  // PR moves the constant, this same assertion pins the flipped state.
  const bits = decodeStatusList(cred.credentialSubject.encodedList);
  assert.equal(bits.length * 8, STATUS_LIST_BIT_LENGTH, "W3C minimum 131,072 bits");
  assert.deepEqual(bits, declaredBits(), "default bits must equal the declared suspension state");
});

test("encodedList is multibase base64url-no-pad ('u' prefix), deterministic", () => {
  const a = buildStatusListCredential(ISSUER_DID, KEY).credentialSubject.encodedList;
  const b = buildStatusListCredential(ISSUER_DID, KEY).credentialSubject.encodedList;
  assert.ok(a.startsWith("u"), "multibase base64url-no-pad prefix required by W3C spec");
  assert.ok(!a.includes("="), "no padding");
  assert.equal(a, b, "same bitstring must encode to identical bytes (re-sign stability)");
});

test("bit semantics: flipping a key-version position sets exactly that bit, MSB-first", () => {
  const cred = buildStatusListCredential(ISSUER_DID, KEY, { flippedKeyVersionPositions: [0, 9] });
  const bits = decodeStatusList(cred.credentialSubject.encodedList);
  assert.equal(statusBitAt(bits, 0), 1);
  assert.equal(statusBitAt(bits, 9), 1);
  assert.equal(statusBitAt(bits, 1), 0);
  assert.equal(statusBitAt(bits, 8), 0);
  // MSB-first byte layout per W3C: bit 0 = 0b1000_0000 of byte 0.
  assert.equal(bits[0], 0b1000_0000);
  assert.equal(bits[1], 0b0100_0000);
  assert.throws(() => buildStatusListCredential(ISSUER_DID, KEY, { flippedKeyVersionPositions: [131_072] }));
});

test("decode refuses a non-multibase encodedList (the rung-1 prefixless dialect)", () => {
  const prefixless = encodeStatusList(new Uint8Array(16)).slice(1);
  assert.throws(() => decodeStatusList(prefixless), /missing "u" prefix/);
});

test("statusListEntry: the subject credential's credentialStatus shape", () => {
  assert.deepEqual(statusListEntry(KEY), {
    id: `${STATUS_LIST_URL}#0`,
    type: "BitstringStatusListEntry",
    statusPurpose: "suspension",
    statusListIndex: "0",
    statusListCredential: STATUS_LIST_URL,
  });
});

test("statusBitAt refuses a non-integer index (NaN from a malformed statusListIndex)", () => {
  const bits = new Uint8Array(16);
  assert.throws(() => statusBitAt(bits, Number.NaN), /not an integer/);
  assert.throws(() => statusBitAt(bits, 0.5), /not an integer/);
  assert.throws(() => statusBitAt(bits, Number.parseInt("banana", 10)), /not an integer/);
});

// ---- The committed served artifact ----

// EXACT BYTES of the served, SIGNED status-list file. The decoded-bitstring
// comparison below is the cross-OS BUILD check (the gzip header's OS byte
// varies by platform), but on its own it would let a rebuilt-but-not-re-signed
// file pass CI carrying a cryptographically dead proof. This pin closes that
// hole: any change to the committed file's bytes — proof included — fails
// loudly. UPDATE THIS PIN ON EVERY LEGITIMATE RE-SIGN of
// status/key-epoch-2026-07.json (sign-status-list.ts), and only then.
const COMMITTED_STATUS_FILE_SHA256 =
  "6c127ed2ac96e4851dbe414f7b5364de8108c03d5c9d56a2066498f0f2f5dabf";

test("committed status/key-epoch-2026-07.json: exact file bytes are pinned (stale-proof guard)", () => {
  const digest = createHash("sha256")
    .update(readFileSync(COMMITTED_STATUS_FILE))
    .digest("hex");
  assert.equal(
    digest,
    COMMITTED_STATUS_FILE_SHA256,
    "the committed status-list bytes changed — if this was a legitimate re-sign, update the pin; if not, the served proof no longer matches the signed document",
  );
});

test("committed status/key-epoch-2026-07.json: signed, fresh, and rebuilds byte-identically", () => {
  const committed = JSON.parse(readFileSync(COMMITTED_STATUS_FILE, "utf8"));

  // Signed by the production did:web with the same DI suite as the subject
  // credential, proof in array form (repo convention since rung 1).
  assert.ok(Array.isArray(committed.proof) && committed.proof.length === 1);
  assert.equal(committed.proof[0].type, "DataIntegrityProof");
  assert.equal(committed.proof[0].cryptosuite, "eddsa-rdfc-2022");
  assert.equal(committed.proof[0].proofPurpose, "assertionMethod");
  assert.equal(
    committed.proof[0].verificationMethod,
    `${ISSUER_DID}#${ACTIVE_KEY_VERSION}`,
  );

  // The document (minus proof) must be what the builder produces — any drift
  // between the builder and the served file is a loud failure. One nuance:
  // the gzip HEADER's OS byte varies by platform (the committed artifact was
  // signed on macOS; CI is Linux), so `encodedList` is compared by its
  // DECODED 16 KiB bitstring — the semantic content verifiers read — while
  // every other field is compared byte-for-byte. Re-sign byte-stability is
  // unaffected: resign runs re-sign the COMMITTED document, not a rebuild.
  const { proof: _proof, ...unsigned } = committed;
  const rebuilt: any = buildStatusListCredential(ISSUER_DID, KEY);
  const committedEncoded = unsigned.credentialSubject.encodedList;
  const rebuiltEncoded = rebuilt.credentialSubject.encodedList;
  assert.ok(committedEncoded.startsWith("u"), "committed encodedList must be multibase-'u'");
  assert.deepEqual(
    decodeStatusList(committedEncoded),
    decodeStatusList(rebuiltEncoded),
    "committed bitstring must equal the builder's bitstring bit-for-bit",
  );
  unsigned.credentialSubject = { ...unsigned.credentialSubject, encodedList: rebuiltEncoded };
  assert.deepEqual(unsigned, rebuilt);

  // And the served list agrees with the declared kill-switch state for the
  // active key version (today: 0, not suspended — SUSPENDED_KEY_VERSION_POSITIONS
  // is empty; a flip PR moves the constant, the re-signed file, and the sha
  // pin together, and this assertion holds through it).
  const bits = decodeStatusList(committedEncoded);
  assert.equal(
    statusBitAt(bits, ACTIVE_KEY_STATUS_INDEX),
    (SUSPENDED_KEY_VERSION_POSITIONS[KEY.statusListFile] ?? []).includes(ACTIVE_KEY_STATUS_INDEX) ? 1 : 0,
  );
});
