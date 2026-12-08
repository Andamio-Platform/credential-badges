// Status-list builder and committed-list invariants, for EVERY key in the
// registry — hermetic (node builtins only, no network, no KMS, no npm install).
//
// The proof of each served list is verified against the published did.json in
// status-list-proof.dep-test.ts, which needs the signing package's npm deps.
// Here: the shape, the validFrom of the key the list covers, the bitstring
// against the committed suspension state, the committed bytes, and a sha pin.
//
// Each list has one key that it COVERS (its registry entry: bit, file, epoch)
// and may be SIGNED by any published key. The covered key's epochStart dates the
// list's validFrom; the signing key's epochStart dates the proof.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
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
import {
  KEY_VERSION_REGION_END,
  loadKeyRegistry,
  parseKeyRegistry,
  statusListUrl,
  type KeyEntry,
} from "../keys/registry.ts";

const REGISTRY = loadKeyRegistry();
const ISSUER_DID = "did:web:credentials.andamio.io";
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLISHED_DID = JSON.parse(readFileSync(join(REPO, ".well-known", "did.json"), "utf8"));

// One SHA-256 pin per served list, keyed by the list's registry fragment: the
// exact bytes of the SIGNED file. Any change to a committed list's bytes (proof
// included) fails here. UPDATE THIS PIN ON EVERY LEGITIMATE RE-SIGN of that list,
// from `shasum -a 256 status/<file>` after the real sign run, in the same commit.
//
// "PENDING-REAL-SIGN" marks a pin whose artifact has not been produced yet. It
// is deliberately red: the list is not committed, or is the pre-re-sign file.
const COMMITTED_STATUS_FILE_SHA256: Readonly<Record<string, string>> = {
  "key-2026-07": "64266f5698dffa9e900c55fd2a95b2dcfd9ed4bd0c9f3e0d114a694b8831a539",
  "key-2026-12": "898046403e988b20ad46bff09dd9e389a4b6de366dc2c7d38c4850a4fa5465d7",
};

/** The bitstring the committed state declares for one status list (MSB-first). */
function declaredBits(file: string): Uint8Array {
  const expected = new Uint8Array(STATUS_LIST_BIT_LENGTH / 8);
  for (const pos of SUSPENDED_KEY_VERSION_POSITIONS[file] ?? []) {
    expected[pos >>> 3] |= 0b1000_0000 >>> (pos & 0b111);
  }
  return expected;
}

function committedList(key: KeyEntry): any {
  return JSON.parse(readFileSync(join(REPO, key.statusListFile), "utf8"));
}

test("registry: key-2026-07 covers bit 0 of key-epoch-2026-07 (70 baked badges index it; never moves)", () => {
  const [key] = REGISTRY;
  assert.equal(key.fragment, "key-2026-07");
  assert.equal(key.statusListFile, "status/key-epoch-2026-07.json");
  assert.equal(key.statusListBit, 0);
  assert.equal(statusListUrl(key), "https://credentials.andamio.io/status/key-epoch-2026-07.json");
});

test("every status/*.json file is a registered list (no orphan lists on the served host)", () => {
  const onDisk = readdirSync(join(REPO, "status")).filter((f) => f.endsWith(".json")).map((f) => `status/${f}`).sort();
  const registered = REGISTRY.map((k) => k.statusListFile).sort();
  assert.deepEqual(onDisk.filter((f) => !registered.includes(f)), [], "status/ files with no registry entry");
});

test("suspension state: keyed by status-list file; each position a registered bit of THAT list, in the key-version region (Rung 8.6)", () => {
  // Each signing key has its own status list, so the committed kill-switch
  // state is one set of positions per list file. A list may only name bits
  // the registry gives it, inside the key-version region, sorted and unique.
  assert.ok(!Array.isArray(SUSPENDED_KEY_VERSION_POSITIONS), "keyed by status-list file, not one global list");
  for (const [file, positions] of Object.entries(SUSPENDED_KEY_VERSION_POSITIONS)) {
    const registered = new Set(REGISTRY.filter((k) => k.statusListFile === file).map((k) => k.statusListBit));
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
  const [first] = REGISTRY;
  const second = {
    ...first,
    kmsKeyVersionName: first.kmsKeyVersionName.replace("/cryptoKeyVersions/1", "/cryptoKeyVersions/2"),
    fragment: "key-2026-08",
    statusListFile: "status/key-epoch-2026-08.json",
    epochStart: "2026-08-01T00:00:00Z",
  };
  const [a, b] = parseKeyRegistry({ keys: [first, second] });
  const suspended = { [a.statusListFile]: [a.statusListBit] };
  const bitsA = decodeStatusList(buildStatusListCredential(ISSUER_DID, a, { suspended }).credentialSubject.encodedList);
  const bitsB = decodeStatusList(buildStatusListCredential(ISSUER_DID, b, { suspended }).credentialSubject.encodedList);
  assert.equal(statusBitAt(bitsA, a.statusListBit), 1, "the suspended key's own list carries the bit");
  assert.ok(bitsB.every((byte) => byte === 0), "the other key's list is untouched");
});

for (const key of REGISTRY) {
  test(`${key.fragment}: unsigned builder output has the W3C shape, its own URL, and validFrom = its epochStart`, () => {
    const cred = buildStatusListCredential(ISSUER_DID, key);
    assert.deepEqual(cred["@context"], ["https://www.w3.org/ns/credentials/v2"]);
    assert.equal(cred.id, statusListUrl(key));
    assert.deepEqual(cred.type, ["VerifiableCredential", "BitstringStatusListCredential"]);
    assert.equal(cred.issuer, ISSUER_DID);
    assert.equal(cred.validFrom, key.epochStart, "validFrom is the COVERED key's epoch start");
    assert.equal(cred.credentialSubject.id, `${statusListUrl(key)}#list`);
    assert.equal(cred.credentialSubject.type, "BitstringStatusList");
    assert.equal(cred.credentialSubject.statusPurpose, "suspension");

    // The default build emits exactly what SUSPENDED_KEY_VERSION_POSITIONS
    // declares for this list (today: empty, all bits zero).
    const bits = decodeStatusList(cred.credentialSubject.encodedList);
    assert.equal(bits.length * 8, STATUS_LIST_BIT_LENGTH, "W3C minimum 131,072 bits");
    assert.deepEqual(bits, declaredBits(key.statusListFile), "default bits must equal the declared suspension state");
  });

  test(`${key.fragment}: statusListEntry points a subject credential at this list's bit`, () => {
    assert.deepEqual(statusListEntry(key), {
      id: `${statusListUrl(key)}#${key.statusListBit}`,
      type: "BitstringStatusListEntry",
      statusPurpose: "suspension",
      statusListIndex: String(key.statusListBit),
      statusListCredential: statusListUrl(key),
    });
  });

  test(`${key.fragment}: committed ${key.statusListFile} exists, covers this key, and rebuilds to its declared state`, () => {
    const committed = committedList(key);
    const { proof: _proof, ...unsigned } = committed;
    assert.equal(committed.id, statusListUrl(key));
    assert.equal(unsigned.validFrom, key.epochStart, "validFrom = the covered key's epochStart");
    const rebuilt: any = buildStatusListCredential(ISSUER_DID, key);
    // The gzip header's OS byte differs by platform, so encodedList is compared
    // by its decoded bitstring; every other field byte-for-byte (deep equal).
    assert.deepEqual(
      decodeStatusList(unsigned.credentialSubject.encodedList),
      decodeStatusList(rebuilt.credentialSubject.encodedList),
      "committed bitstring must equal the builder's bitstring bit-for-bit",
    );
    unsigned.credentialSubject = { ...unsigned.credentialSubject, encodedList: rebuilt.credentialSubject.encodedList };
    assert.deepEqual(unsigned, rebuilt);
  });

  test(`${key.fragment}: committed ${key.statusListFile} carries the declared suspension state for its bit`, () => {
    const bits = decodeStatusList(committedList(key).credentialSubject.encodedList);
    assert.equal(
      statusBitAt(bits, key.statusListBit),
      (SUSPENDED_KEY_VERSION_POSITIONS[key.statusListFile] ?? []).includes(key.statusListBit) ? 1 : 0,
    );
  });

  test(`${key.fragment}: committed ${key.statusListFile} is signed by a published key, with the proof shape the repo uses`, () => {
    const committed = committedList(key);
    assert.ok(Array.isArray(committed.proof) && committed.proof.length === 1, "proof in array form");
    assert.equal(committed.proof[0].type, "DataIntegrityProof");
    assert.equal(committed.proof[0].cryptosuite, "eddsa-rdfc-2022");
    assert.equal(committed.proof[0].proofPurpose, "assertionMethod");
    // ANY published key may sign ANY list: the signing key is whichever
    // registry fragment the proof names, and that fragment must be in did.json.
    const vm = committed.proof[0].verificationMethod;
    const fragment = String(vm).split("#")[1];
    const signer = REGISTRY.find((k) => k.fragment === fragment);
    assert.ok(signer, `proof signed by ${vm}, which is not a registered key`);
    assert.ok(
      (PUBLISHED_DID.verificationMethod ?? []).some((m: any) => m.id === vm),
      `${vm} is not published in .well-known/did.json`,
    );
    // The signing key's epoch dates the proof (deterministic re-sign).
    assert.equal(committed.proof[0].created, signer.epochStart, "proof.created = the SIGNING key's epochStart");
  });

  test(`${key.fragment}: committed ${key.statusListFile} matches its pin (exact bytes, proof included)`, () => {
    const pin = COMMITTED_STATUS_FILE_SHA256[key.fragment];
    assert.ok(pin !== undefined, `no sha pin for ${key.fragment}: add one to COMMITTED_STATUS_FILE_SHA256`);
    const digest = createHash("sha256").update(readFileSync(join(REPO, key.statusListFile))).digest("hex");
    assert.equal(
      digest,
      pin,
      `${key.statusListFile} bytes changed. A legitimate re-sign updates this pin (shasum -a 256 status/...); otherwise the served proof no longer matches the signed document.`,
    );
  });
}

test("encodedList is multibase base64url-no-pad ('u' prefix), deterministic", () => {
  const a = buildStatusListCredential(ISSUER_DID, REGISTRY[0]).credentialSubject.encodedList;
  const b = buildStatusListCredential(ISSUER_DID, REGISTRY[0]).credentialSubject.encodedList;
  assert.ok(a.startsWith("u"), "multibase base64url-no-pad prefix required by W3C spec");
  assert.ok(!a.includes("="), "no padding");
  assert.equal(a, b, "same bitstring must encode to identical bytes (re-sign stability)");
});

test("bit semantics: flipping a key-version position sets exactly that bit, MSB-first", () => {
  const cred = buildStatusListCredential(ISSUER_DID, REGISTRY[0], { flippedKeyVersionPositions: [0, 9] });
  const bits = decodeStatusList(cred.credentialSubject.encodedList);
  assert.equal(statusBitAt(bits, 0), 1);
  assert.equal(statusBitAt(bits, 9), 1);
  assert.equal(statusBitAt(bits, 1), 0);
  assert.equal(statusBitAt(bits, 8), 0);
  // MSB-first byte layout per W3C: bit 0 = 0b1000_0000 of byte 0.
  assert.equal(bits[0], 0b1000_0000);
  assert.equal(bits[1], 0b0100_0000);
  assert.throws(() => buildStatusListCredential(ISSUER_DID, REGISTRY[0], { flippedKeyVersionPositions: [131_072] }));
});

test("decode refuses a non-multibase encodedList (the rung-1 prefixless dialect)", () => {
  const prefixless = encodeStatusList(new Uint8Array(16)).slice(1);
  assert.throws(() => decodeStatusList(prefixless), /missing "u" prefix/);
});

test("statusBitAt refuses a non-integer index (NaN from a malformed statusListIndex)", () => {
  const bits = new Uint8Array(16);
  assert.throws(() => statusBitAt(bits, Number.NaN), /not an integer/);
  assert.throws(() => statusBitAt(bits, 0.5), /not an integer/);
  assert.throws(() => statusBitAt(bits, Number.parseInt("banana", 10)), /not an integer/);
});
