// Rung 8.6 · Kill-switch flip tool invariants — hermetic (node builtins only,
// no network, no KMS, no npm install). Ephemeral material only: every flip
// here operates on the committed status file or in-memory fixtures; signing
// never happens in this suite (the tool never signs — that is its contract).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

import {
  FLIP_PURPOSES,
  flipBitInBitstring,
  keyVersionAtPosition,
  nextSuspendedState,
  prepareFlip,
  renderNextSteps,
  serializePayload,
} from "./flip-status-bit.ts";
import {
  STATUS_LIST_BIT_LENGTH,
  SUSPENDED_KEY_VERSION_POSITIONS,
  buildStatusListCredential,
  decodeStatusList,
  statusBitAt,
} from "../signing/status-list.ts";
import { KEY_VERSION_REGION_END, loadKeyRegistry } from "../keys/registry.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY_EPOCH = "key-epoch-2026-07";
const COMMITTED = readFileSync(join(REPO, "status", `${KEY_EPOCH}.json`));
const ISSUER_DID = "did:web:credentials.andamio.io";

// ---- flipBitInBitstring: the pure bit primitive ----

test("flip changes exactly the flipped bit; every other bit is untouched", () => {
  const bits = new Uint8Array(STATUS_LIST_BIT_LENGTH / 8);
  const flipped = flipBitInBitstring(bits, 0);
  let diff = 0;
  for (let i = 0; i < STATUS_LIST_BIT_LENGTH; i++) {
    if (statusBitAt(bits, i) !== statusBitAt(flipped, i)) diff += 1;
  }
  assert.equal(diff, 1, "exactly one bit differs");
  assert.equal(statusBitAt(flipped, 0), 1);
  // MSB-first per W3C: bit 0 = 0b1000_0000 of byte 0.
  assert.equal(flipped[0], 0b1000_0000);
  assert.equal(statusBitAt(bits, 0), 0, "input is not mutated");
});

test("re-flip restores the original bitstring byte-for-byte", () => {
  const bits = Uint8Array.from({ length: STATUS_LIST_BIT_LENGTH / 8 }, (_, i) => i % 251);
  assert.deepEqual(flipBitInBitstring(flipBitInBitstring(bits, 9), 9), bits);
});

test("flipBitInBitstring refuses NaN, fractions, and out-of-range indices", () => {
  const bits = new Uint8Array(16);
  assert.throws(() => flipBitInBitstring(bits, Number.NaN), /not an integer/);
  assert.throws(() => flipBitInBitstring(bits, 0.5), /not an integer/);
  assert.throws(() => flipBitInBitstring(bits, Number.parseInt("banana", 10)), /not an integer/);
  assert.throws(() => flipBitInBitstring(bits, -1), /out of range/);
  assert.throws(() => flipBitInBitstring(bits, 128), /out of range/);
});

// ---- keyVersionAtPosition: registry + reserved-region enforcement ----

test("keyVersionAtPosition: a bit belongs to the key the registry lists for THAT list", () => {
  assert.equal(keyVersionAtPosition(0, KEY_EPOCH), "key-2026-07");
  assert.throws(
    () => keyVersionAtPosition(0, "key-epoch-2026-08"),
    /not a registered key-version position/,
    "bit 0 of a list the registry does not list must not resolve to key-2026-07",
  );
});

test("keyVersionAtPosition: unregistered and reserved positions refuse", () => {
  assert.throws(() => keyVersionAtPosition(1, KEY_EPOCH), /not a registered key-version position/);
  assert.throws(() => keyVersionAtPosition(KEY_VERSION_REGION_END, KEY_EPOCH), /reserved-zero region/);
  assert.throws(() => keyVersionAtPosition(STATUS_LIST_BIT_LENGTH, KEY_EPOCH), /out of range/);
  assert.throws(() => keyVersionAtPosition(Number.NaN, KEY_EPOCH), /not an integer/);
});

// ---- prepareFlip on the committed served artifact ----

test("prepareFlip(committed, compromised-key): bit 0 flips; everything else byte-stable", () => {
  const result = prepareFlip(COMMITTED, KEY_EPOCH, 0, "compromised-key");
  assert.equal(result.before, 0);
  assert.equal(result.after, 1);
  assert.equal(result.keyVersion, "key-2026-07");
  assert.equal(
    result.committedSha256,
    createHash("sha256").update(COMMITTED).digest("hex"),
  );

  const committed = JSON.parse(COMMITTED.toString("utf8"));
  const unsigned: any = result.unsigned;

  // The proof is stripped (it no longer covers the flipped list) and ONLY the
  // encodedList changed — every other field is identical to the committed doc.
  assert.ok(!("proof" in unsigned), "unsigned payload must carry no proof");
  const { proof: _p, ...committedUnsigned } = committed;
  const { credentialSubject: cs1, ...restCommitted } = committedUnsigned;
  const { credentialSubject: cs2, ...restFlipped } = unsigned;
  assert.deepEqual(restFlipped, restCommitted);
  const { encodedList: _e1, ...cs1Rest } = cs1;
  const { encodedList: _e2, ...cs2Rest } = cs2;
  assert.deepEqual(cs2Rest, cs1Rest);

  // Decoded bitstrings differ in exactly bit 0.
  const before = decodeStatusList(cs1.encodedList);
  const after = decodeStatusList(cs2.encodedList);
  let diff = 0;
  for (let i = 0; i < STATUS_LIST_BIT_LENGTH; i++) {
    if (statusBitAt(before, i) !== statusBitAt(after, i)) diff += 1;
  }
  assert.equal(diff, 1);
  assert.equal(statusBitAt(after, 0), 1, "bit 0 (key-2026-07) is now suspended");
});

test("restore un-flips: flip -> restore round-trips to the committed unsigned doc", () => {
  const flipped = prepareFlip(COMMITTED, KEY_EPOCH, 0, "compromised-key");
  // Re-attach a dummy proof so the restore starts from a "signed" flipped list
  // (the tool refuses an unsigned base — in real ops the flipped list is
  // re-signed before it is ever committed).
  const flippedSigned = { ...flipped.unsigned, proof: JSON.parse(COMMITTED.toString("utf8")).proof };
  const restored = prepareFlip(
    Buffer.from(serializePayload(flippedSigned)),
    KEY_EPOCH,
    0,
    "restore",
  );
  assert.equal(restored.before, 1);
  assert.equal(restored.after, 0);
  const { proof: _p, ...committedUnsigned } = JSON.parse(COMMITTED.toString("utf8"));
  // The committed artifact was gzipped on macOS and CI re-encodes on Linux;
  // the gzip HEADER's OS byte differs across platforms (the repo-wide
  // committed-artifact convention, see status-list.test.ts). So compare the
  // DECODED bitstring bit-for-bit and every other field byte-for-byte.
  const restoredUnsigned: any = restored.unsigned;
  assert.deepEqual(
    decodeStatusList(restoredUnsigned.credentialSubject.encodedList),
    decodeStatusList(committedUnsigned.credentialSubject.encodedList),
    "restore must reproduce the committed bitstring bit-for-bit",
  );
  restoredUnsigned.credentialSubject = {
    ...restoredUnsigned.credentialSubject,
    encodedList: committedUnsigned.credentialSubject.encodedList,
  };
  assert.equal(
    serializePayload(restoredUnsigned),
    serializePayload(committedUnsigned),
    "every other field must round-trip byte-identically",
  );
});

test("prepared payload = what the hardened re-sign will build (builder coherence)", () => {
  // sign-status-list.ts signs buildStatusListCredential(ISSUER_DID, key), which
  // reads SUSPENDED_KEY_VERSION_POSITIONS for its own list. After the flip PR
  // sets the constant to nextSuspendedState, builder output and this tool's
  // payload must agree — same fields, same decoded bitstring.
  const result = prepareFlip(COMMITTED, KEY_EPOCH, 0, "compromised-key");
  assert.deepEqual(nextSuspendedState(result), { [`status/${KEY_EPOCH}.json`]: [0] });
  const rebuilt: any = buildStatusListCredential(ISSUER_DID, loadKeyRegistry()[0], {
    suspended: nextSuspendedState(result),
  });
  const unsigned: any = result.unsigned;
  assert.deepEqual(
    decodeStatusList(unsigned.credentialSubject.encodedList),
    decodeStatusList(rebuilt.credentialSubject.encodedList),
    "tool payload and builder must encode the same bitstring",
  );
  unsigned.credentialSubject = {
    ...unsigned.credentialSubject,
    encodedList: rebuilt.credentialSubject.encodedList,
  };
  assert.deepEqual(unsigned, rebuilt);
});

// ---- refusals ----

test("prepareFlip refuses bad purposes, epochs, indices, and no-op flips", () => {
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, 0, "revocation"), /unknown purpose/);
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, 0, ""), /unknown purpose/);
  assert.throws(() => prepareFlip(COMMITTED, "2026-07", 0, "compromised-key"), /key-epoch-YYYY-MM/);
  assert.throws(
    () => prepareFlip(COMMITTED, "key-epoch-2026-08", 0, "compromised-key"),
    /id mismatch/,
    "epoch must match the committed list's id",
  );
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, Number.NaN, "compromised-key"), /not an integer/);
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, -1, "compromised-key"), /out of range/);
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, STATUS_LIST_BIT_LENGTH, "compromised-key"), /out of range/);
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, 64, "compromised-key"), /reserved-zero/);
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, 1, "compromised-key"), /not a registered/);
  // Direction guards: the committed list has bit 0 = 0 today.
  assert.throws(() => prepareFlip(COMMITTED, KEY_EPOCH, 0, "restore"), /already 0/);
});

test("prepareFlip refuses an unsigned or non-suspension base document", () => {
  const committed = JSON.parse(COMMITTED.toString("utf8"));
  const { proof: _p, ...unsigned } = committed;
  assert.throws(
    () => prepareFlip(Buffer.from(serializePayload(unsigned)), KEY_EPOCH, 0, "compromised-key"),
    /no proof/,
  );
  const wrongPurpose = structuredClone(committed);
  wrongPurpose.credentialSubject.statusPurpose = "revocation";
  assert.throws(
    () => prepareFlip(Buffer.from(serializePayload(wrongPurpose)), KEY_EPOCH, 0, "compromised-key"),
    /statusPurpose/,
  );
});

// ---- operator guidance ----

test("next-steps output names the hardened re-sign, the constant, and the sha-pin procedure", () => {
  const result = prepareFlip(COMMITTED, KEY_EPOCH, 0, "compromised-key");
  const steps = renderNextSteps(result);
  // The tool prepares; the operator signs via the existing hardened path.
  assert.match(steps, /npm run sign:status -- --list key-2026-07 --signer kms/);
  assert.match(steps, /exactly ONE KMS call/);
  // The flip lands in code: the committed constant the builder + CI read.
  assert.match(
    steps,
    /SUSPENDED_KEY_VERSION_POSITIONS: Readonly<Record<string, readonly number\[\]>> = \{"status\/key-epoch-2026-07\.json":\[0\]\}/,
  );
  // The committed-file sha-pin test's update procedure is referenced.
  assert.match(steps, /COMMITTED_STATUS_FILE_SHA256\["key-2026-07"\]/);
  assert.match(steps, /shasum -a 256 status\/key-epoch-2026-07\.json/);
  assert.match(steps, /UPDATE THIS PIN ON EVERY LEGITIMATE RE-SIGN/);
  // Propagation + the required cross-verifier read (runbook residual risk 1).
  assert.match(steps, /max-age=3600/);
  assert.match(steps, /cross-verifier read/);
  assert.match(steps, /andamio-ops\/runbooks\/credential-badges\/key-compromise\.md/);
  assert.match(steps, /NOTHING IS SIGNED/);
});

test("purposes are exactly the compromised-key flip purpose plus the false-alarm stand-down", () => {
  assert.deepEqual([...FLIP_PURPOSES], ["compromised-key", "restore"]);
});

test("nextSuspendedState keeps the other lists' entries and touches only this list", () => {
  const result = prepareFlip(COMMITTED, KEY_EPOCH, 0, "compromised-key");
  const other = "status/key-epoch-2026-08.json";
  assert.deepEqual(nextSuspendedState(result, { [other]: [0] }), {
    [other]: [0],
    [`status/${KEY_EPOCH}.json`]: [0],
  });
});

test("today's committed state: no key version suspended (kill-switch armed, not fired)", () => {
  assert.deepEqual({ ...SUSPENDED_KEY_VERSION_POSITIONS }, {});
  const bits = decodeStatusList(
    JSON.parse(COMMITTED.toString("utf8")).credentialSubject.encodedList,
  );
  assert.equal(statusBitAt(bits, loadKeyRegistry()[0].statusListBit), 0);
});
