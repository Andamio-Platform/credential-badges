// Encoding unit tests for the did.json regenerator. Runs hermetically (no
// network, no KMS) — every assertion pins to independently-known-good values,
// so a wrong encoder fails rather than rubber-stamps itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  spkiPemToRawPublicKey,
  rawPublicKeyToMultibase,
  multibaseToRawPublicKey,
  base58Encode,
  base58Decode,
  buildDidDocument,
  serializeDidDocument,
} from "./gen-did-json.ts";
import { loadKeyRegistry, kmsGcloudArgs, findKeyByKmsName } from "../keys/registry.ts";

// Ground truth (verified live 2026-07-10) — the KMS signing key's public key.
const KMS_V1_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAMY1U557RY5Z/GJ5kmrvNIkHcZL9sv+mNfDsaYP7VUBQ=
-----END PUBLIC KEY-----`;
const EXPECTED_RAW_HEX =
  "318d54e79ed163967f189e649abbcd2241dc64bf6cbfe98d7c3b1a60fed55014";
const EXPECTED_MULTIBASE = "z6Mkhnh1woBUSSQHjknh8jvjKax5hNAEZ37LEfWfnC2FYjt7";

// The second key (key-2026-12, europe-west4). Its SPKI is the value the
// registry commits; the derivation below runs through the repo's own encoder.
const KMS_V2_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA/S3QDL5HoXqV4edAmIasbL99oPbJPWfwBZ0fHUyf8MA=
-----END PUBLIC KEY-----`;
const V2_RAW_HEX = "fd2dd00cbe47a17a95e1e7409886ac6cbf7da0f6c93d67f0059d1f1d4c9ff0c0";
const V2_MULTIBASE = "z6MkwVZi8ffxScv21qvgyeQeXdJcvVQz2f8SBN5tnEn6SHiX";

const DID = "did:web:credentials.andamio.io";
const ACTIVE_KMS_NAME =
  "projects/andamio-credentials/locations/us-central1/keyRings/credential-badges-issuer/cryptoKeys/vc-sign-ed25519/cryptoKeyVersions/1";
const V2_KMS_NAME =
  "projects/andamio-credentials/locations/europe-west4/keyRings/credential-badges-issuer-eu/cryptoKeys/vc-sign-ed25519-eu/cryptoKeyVersions/1";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DID_JSON_PATH = fileURLToPath(
  new URL("../.well-known/did.json", import.meta.url),
);
const GEN_FILE = path.join(HERE, "gen-did-json.ts");

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

test("SPKI PEM strips to the raw 32-byte Ed25519 key", () => {
  const raw = spkiPemToRawPublicKey(KMS_V1_PEM);
  assert.equal(raw.length, 32);
  assert.equal(hex(raw), EXPECTED_RAW_HEX);
});

test("raw key encodes to the pinned publicKeyMultibase", () => {
  const raw = spkiPemToRawPublicKey(KMS_V1_PEM);
  assert.equal(rawPublicKeyToMultibase(raw), EXPECTED_MULTIBASE);
});

test("the key-2026-12 SPKI derives to the registry's publicKeyMultibase via the repo encoder", () => {
  const raw = spkiPemToRawPublicKey(KMS_V2_PEM);
  assert.equal(hex(raw), V2_RAW_HEX);
  assert.equal(rawPublicKeyToMultibase(raw), V2_MULTIBASE);
});

test("multibase round-trips back to the raw key bytes", () => {
  assert.equal(hex(multibaseToRawPublicKey(EXPECTED_MULTIBASE)), EXPECTED_RAW_HEX);
  assert.equal(hex(multibaseToRawPublicKey(V2_MULTIBASE)), V2_RAW_HEX);
});

test("generation is deterministic — same registry in, byte-identical output", () => {
  assert.equal(
    serializeDidDocument(buildDidDocument(loadKeyRegistry())),
    serializeDidDocument(buildDidDocument(loadKeyRegistry())),
  );
});

test("buildDidDocument lists every key in verificationMethod and assertionMethod, in the order given", () => {
  const doc: any = buildDidDocument([
    { fragment: "key-b", publicKeyMultibase: V2_MULTIBASE },
    { fragment: "key-a", publicKeyMultibase: EXPECTED_MULTIBASE },
  ], "did:example:two-keys");
  assert.equal(doc.id, "did:example:two-keys");
  assert.deepEqual(doc.verificationMethod.map((m: any) => m.id), [
    "did:example:two-keys#key-b",
    "did:example:two-keys#key-a",
  ]);
  assert.deepEqual(doc.assertionMethod, [
    "did:example:two-keys#key-b",
    "did:example:two-keys#key-a",
  ]);
  assert.deepEqual(doc.verificationMethod[1], {
    id: "did:example:two-keys#key-a",
    type: "Multikey",
    controller: "did:example:two-keys",
    publicKeyMultibase: EXPECTED_MULTIBASE,
  });
});

test("emitted document byte-matches the committed .well-known/did.json", () => {
  const emitted = serializeDidDocument(buildDidDocument(loadKeyRegistry()));
  const committed = readFileSync(DID_JSON_PATH, "utf8");
  assert.equal(emitted, committed);
});

test("default mode emits the committed did.json with no gcloud and no KMS env (retired keys are committed data)", () => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", GEN_FILE], {
    env: {},
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, readFileSync(DID_JSON_PATH, "utf8"));
});

test("--from-kms refuses before any gcloud call when KMS_KEY_VERSION_NAME is unset", () => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", GEN_FILE, "--from-kms"], {
    env: {},
    encoding: "utf8",
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /KMS_KEY_VERSION_NAME is required/);
});

// A stand-in `gcloud` that records its argv and prints a PEM from a file. It
// lets the --from-kms path run end to end with no KMS and no credentials.
function fakeGcloud(pem: string): { dir: string; argsFile: string; pemFile: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "gen-did-json-test-"));
  const argsFile = path.join(dir, "args.txt");
  const pemFile = path.join(dir, "key.pem");
  writeFileSync(pemFile, pem);
  const script = path.join(dir, "gcloud");
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > "$FAKE_GCLOUD_ARGS"\n/bin/cat "$FAKE_GCLOUD_PEM"\n`);
  chmodSync(script, 0o755);
  return { dir, argsFile, pemFile };
}

function runFromKms(kmsKeyVersionName: string, pem: string) {
  const fake = fakeGcloud(pem);
  try {
    const run = spawnSync(process.execPath, ["--experimental-strip-types", GEN_FILE, "--from-kms"], {
      env: {
        PATH: fake.dir,
        KMS_KEY_VERSION_NAME: kmsKeyVersionName,
        FAKE_GCLOUD_ARGS: fake.argsFile,
        FAKE_GCLOUD_PEM: fake.pemFile,
      },
      encoding: "utf8",
    });
    const args = existsSync(fake.argsFile) ? readFileSync(fake.argsFile, "utf8").trimEnd().split("\n") : null;
    return { run, args };
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
}

test("--from-kms fetches only the active key, with gcloud args derived from its registry resource name", () => {
  const { run, args } = runFromKms(V2_KMS_NAME, KMS_V2_PEM);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, readFileSync(DID_JSON_PATH, "utf8"));
  assert.deepEqual(args, kmsGcloudArgs(V2_KMS_NAME).getPublicKey);
});

test("--from-kms refuses when the KMS key differs from the registry's committed public key", () => {
  const { run } = runFromKms(ACTIVE_KMS_NAME, KMS_V2_PEM);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /registry commits/);
});

test("the active key used by the --from-kms test is the registry's key-2026-07 entry", () => {
  assert.equal(findKeyByKmsName(loadKeyRegistry(), ACTIVE_KMS_NAME).fragment, "key-2026-07");
});

test("malformed / non-Ed25519 PEM is rejected, never silently truncated", () => {
  assert.throws(() => spkiPemToRawPublicKey(""), /empty PEM/);
  // Valid base64 but wrong length (RSA-ish stub).
  assert.throws(
    () => spkiPemToRawPublicKey("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----"),
    /expected 44 DER bytes/,
  );
  // Correct length, wrong algorithm OID in the header.
  const wrongHeader = Buffer.concat([
    Buffer.from("302a300506032b6571032100", "hex"), // 0x2b6571 != Ed25519 0x2b6570
    Buffer.alloc(32),
  ]).toString("base64");
  assert.throws(
    () => spkiPemToRawPublicKey(`-----BEGIN PUBLIC KEY-----\n${wrongHeader}\n-----END PUBLIC KEY-----`),
    /unexpected DER header/,
  );
});

test("base58 preserves leading zero bytes (encoder tail guard)", () => {
  const withLeadingZeros = new Uint8Array([0, 0, 1, 2, 3]);
  const encoded = base58Encode(withLeadingZeros);
  assert.ok(encoded.startsWith("11"), `expected two '1' prefixes, got ${encoded}`);
  assert.deepEqual(base58Decode(encoded), withLeadingZeros);
});

// Negative paths of the decode/encode guards. multibaseToRawPublicKey backs the
// key-pin invariant (did-pin.test.ts), so its rejection branches must hold —
// otherwise a malformed pin could slip through instead of failing loudly.
test("multibaseToRawPublicKey rejects a non-'z' (non-base58btc) multibase", () => {
  assert.throws(() => multibaseToRawPublicKey("f6Mkabc"), /base58btc multibase/);
});

test("multibaseToRawPublicKey rejects a non-0xed01 (non-Ed25519) multicodec", () => {
  // A valid 'z' base58btc string whose 34 decoded bytes are NOT 0xed01-prefixed.
  const notEd25519 = "z" + base58Encode(new Uint8Array([0xec, 0x01, ...new Array(32).fill(7)]));
  assert.throws(() => multibaseToRawPublicKey(notEd25519), /not a 0xed01/);
});

test("base58Decode rejects characters outside the base58 alphabet", () => {
  assert.throws(() => base58Decode("0OIl"), /invalid base58 character/);
});

test("rawPublicKeyToMultibase rejects a wrong-length key", () => {
  assert.throws(() => rawPublicKeyToMultibase(new Uint8Array(31)), /expected 32-byte/);
});

test("a withdrawn key is left out of verificationMethod and assertionMethod; did.json never carries `revoked`", () => {
  const doc: any = buildDidDocument([
    { fragment: "key-a", publicKeyMultibase: EXPECTED_MULTIBASE, revoked: "2026-12-14T09:30:00Z" },
    { fragment: "key-b", publicKeyMultibase: V2_MULTIBASE },
  ], "did:example:withdrawn");
  assert.deepEqual(doc.verificationMethod.map((m: any) => m.id), ["did:example:withdrawn#key-b"]);
  assert.deepEqual(doc.assertionMethod, ["did:example:withdrawn#key-b"]);
  assert.doesNotMatch(serializeDidDocument(doc), /revoked|key-a|z6Mkhnh1/);
});
