// Key registry tests: the loader's validation rules and the committed registry
// content. Hermetic: no network, no KMS. Runs in the signing-hardening CI job.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  KEY_REGISTRY_FILE,
  loadKeyRegistry,
  parseKeyRegistry,
  findKeyByKmsName,
  statusListUrl,
  verificationMethodId,
  activeKeyFromEnv,
  assertSignable,
  kmsGcloudArgs,
  KEY_VERSION_REGION_END,
  type KeyEntry,
} from "./registry.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");

const KMS_NAME =
  "projects/andamio-credentials/locations/us-central1/keyRings/credential-badges-issuer/cryptoKeys/vc-sign-ed25519/cryptoKeyVersions/1";

function entry(overrides: Partial<Record<keyof KeyEntry, unknown>> = {}): Record<string, unknown> {
  return {
    kmsKeyVersionName: KMS_NAME,
    fragment: "key-2026-07",
    statusListFile: "status/key-epoch-2026-07.json",
    statusListBit: 0,
    epochStart: "2026-07-01T00:00:00Z",
    publicKeyMultibase: "z6Mkhnh1woBUSSQHjknh8jvjKax5hNAEZ37LEfWfnC2FYjt7",
    ...overrides,
  };
}

function registryOf(...entries: Record<string, unknown>[]): unknown {
  return { keys: entries };
}

test("committed registry holds the two keys in chronological order, with the pinned values", () => {
  const keys = loadKeyRegistry();
  assert.deepEqual(keys.map((k) => k.fragment), ["key-2026-07", "key-2026-12"]);
  assert.deepEqual(keys[0], {
    kmsKeyVersionName: KMS_NAME,
    fragment: "key-2026-07",
    statusListFile: "status/key-epoch-2026-07.json",
    statusListBit: 0,
    epochStart: "2026-07-01T00:00:00Z",
    publicKeyMultibase: "z6Mkhnh1woBUSSQHjknh8jvjKax5hNAEZ37LEfWfnC2FYjt7",
  });
  assert.deepEqual(keys[1], {
    kmsKeyVersionName: "projects/andamio-credentials/locations/europe-west4/keyRings/credential-badges-issuer-eu/cryptoKeys/vc-sign-ed25519-eu/cryptoKeyVersions/1",
    fragment: "key-2026-12",
    statusListFile: "status/key-epoch-2026-12.json",
    statusListBit: 0,
    epochStart: "2026-12-01T00:00:00Z",
    publicKeyMultibase: "z6MkwVZi8ffxScv21qvgyeQeXdJcvVQz2f8SBN5tnEn6SHiX",
  });
});

test("every published registry key is in .well-known/did.json with its public key, and no withdrawn key is", () => {
  const did = JSON.parse(readFileSync(path.join(REPO, ".well-known", "did.json"), "utf8"));
  for (const key of loadKeyRegistry()) {
    const vm = did.verificationMethod.find((m: any) => m.id === `did:web:credentials.andamio.io#${key.fragment}`);
    if (key.revoked !== undefined) {
      assert.equal(vm, undefined, `did.json must not publish the withdrawn fragment ${key.fragment}`);
      continue;
    }
    assert.ok(vm, `did.json publishes the registry fragment ${key.fragment}`);
    assert.equal(vm.publicKeyMultibase, key.publicKeyMultibase);
  }
});

test("every registry key's status-list file exists under status/ and is a BitstringStatusListCredential", () => {
  for (const key of loadKeyRegistry()) {
    assert.match(key.statusListFile, /^status\/[A-Za-z0-9._-]+\.json$/);
    const file = path.join(REPO, key.statusListFile);
    assert.ok(existsSync(file), `${key.fragment}: ${key.statusListFile} is registered but not committed`);
    const list = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(list.type.includes("BitstringStatusListCredential"), true, `${key.statusListFile} type`);
  }
});

test("committed registry: every key has an epochStart instant, and the two keys' epochs are the stated ones", () => {
  const starts = Object.fromEntries(loadKeyRegistry().map((k) => [k.fragment, k.epochStart]));
  assert.deepEqual(starts, { "key-2026-07": "2026-07-01T00:00:00Z", "key-2026-12": "2026-12-01T00:00:00Z" });
});

test("parse accepts a well-formed registry", () => {
  const keys = parseKeyRegistry(registryOf(entry()));
  assert.equal(keys[0].fragment, "key-2026-07");
});

test("parse refuses a registry with no keys", () => {
  assert.throws(() => parseKeyRegistry({ keys: [] }), /at least one key/);
});

test("parse refuses a duplicate KMS key version name", () => {
  assert.throws(
    () => parseKeyRegistry(registryOf(entry(), entry({ fragment: "key-2026-08", statusListFile: "status/key-epoch-2026-08.json" }))),
    /duplicate kmsKeyVersionName/,
  );
});

test("parse refuses a duplicate did.json fragment", () => {
  assert.throws(
    () => parseKeyRegistry(registryOf(entry(), entry({ kmsKeyVersionName: KMS_NAME.replace("/1", "/2"), statusListFile: "status/other.json" }))),
    /duplicate fragment/,
  );
});

test("parse refuses two keys sharing a status-list file, whatever their bits (one list per key)", () => {
  const second = { kmsKeyVersionName: KMS_NAME.replace("/1", "/2"), fragment: "key-2026-08", epochStart: "2026-08-01T00:00:00Z" };
  for (const statusListBit of [0, 1]) {
    assert.throws(
      () => parseKeyRegistry(registryOf(entry(), entry({ ...second, statusListBit }))),
      /duplicate statusListFile/,
    );
  }
});

test("parse refuses keys whose epochStart does not increase (registry order is publish order)", () => {
  const second = {
    kmsKeyVersionName: KMS_NAME.replace("/1", "/2"),
    fragment: "key-2026-08",
    statusListFile: "status/key-epoch-2026-08.json",
    statusListBit: 1,
  };
  assert.equal(parseKeyRegistry(registryOf(entry(), entry({ ...second, epochStart: "2026-08-01T00:00:00Z" }))).length, 2);
  for (const epochStart of ["2026-07-01T00:00:00Z", "2026-06-01T00:00:00Z"]) {
    assert.throws(() => parseKeyRegistry(registryOf(entry(), entry({ ...second, epochStart }))), /must be later/);
  }
});

test("parse refuses a field that is missing", () => {
  const e = entry();
  delete (e as any).statusListBit;
  assert.throws(() => parseKeyRegistry(registryOf(e)), /statusListBit/);
});

test("parse refuses a KMS name that is not a CryptoKeyVersion resource name", () => {
  assert.throws(() => parseKeyRegistry(registryOf(entry({ kmsKeyVersionName: "vc-sign-ed25519" }))), /kmsKeyVersionName/);
});

test("parse refuses a fragment that would not be a safe URL fragment", () => {
  assert.throws(() => parseKeyRegistry(registryOf(entry({ fragment: "key #1" }))), /fragment/);
});

test("parse refuses a status-list file outside status/", () => {
  assert.throws(() => parseKeyRegistry(registryOf(entry({ statusListFile: "../secrets.json" }))), /statusListFile/);
  assert.throws(() => parseKeyRegistry(registryOf(entry({ statusListFile: "keys/x.json" }))), /statusListFile/);
});

test("parse refuses a non-integer or out-of-range bit", () => {
  assert.throws(() => parseKeyRegistry(registryOf(entry({ statusListBit: 1.5 }))), /statusListBit/);
  assert.throws(() => parseKeyRegistry(registryOf(entry({ statusListBit: -1 }))), /statusListBit/);
  assert.throws(() => parseKeyRegistry(registryOf(entry({ statusListBit: 131072 }))), /statusListBit/);
});

test("parse refuses a missing or non-instant epochStart", () => {
  const e = entry();
  delete (e as any).epochStart;
  assert.throws(() => parseKeyRegistry(registryOf(e)), /epochStart/);
  assert.throws(() => parseKeyRegistry(registryOf(entry({ epochStart: "2026-07-01" }))), /epochStart/);
  assert.throws(() => parseKeyRegistry(registryOf(entry({ epochStart: "2026-02-30T00:00:00Z" }))), /epochStart/);
  assert.throws(() => parseKeyRegistry(registryOf(entry({ epochStart: "2026-07-01T00:00:00+02:00" }))), /epochStart/);
});

test("parse refuses a public key that is not multibase base58btc", () => {
  assert.throws(() => parseKeyRegistry(registryOf(entry({ publicKeyMultibase: "abc" }))), /publicKeyMultibase/);
});

test("findKeyByKmsName returns the entry, and refuses an unknown name with a clear error", () => {
  const keys = parseKeyRegistry(registryOf(entry()));
  assert.equal(findKeyByKmsName(keys, KMS_NAME).fragment, "key-2026-07");
  assert.throws(
    () => findKeyByKmsName(keys, KMS_NAME.replace("/1", "/9")),
    /not in the key registry/,
  );
});

test("the registry file path is keys/registry.json next to this module", () => {
  assert.equal(KEY_REGISTRY_FILE, path.join(HERE, "registry.json"));
});

test("the verification method id and status-list URL are derived from the entry (the values published today)", () => {
  const [key] = loadKeyRegistry();
  assert.equal(verificationMethodId(key), "did:web:credentials.andamio.io#key-2026-07");
  assert.equal(statusListUrl(key), "https://credentials.andamio.io/status/key-epoch-2026-07.json");
});

test("activeKeyFromEnv resolves KMS_KEY_VERSION_NAME through the registry, and refuses missing or unknown names", () => {
  const keys = parseKeyRegistry(registryOf(entry()));
  assert.equal(activeKeyFromEnv({ KMS_KEY_VERSION_NAME: KMS_NAME }, keys).fragment, "key-2026-07");
  assert.throws(() => activeKeyFromEnv({}, keys), /KMS_KEY_VERSION_NAME is required/);
  assert.throws(() => activeKeyFromEnv({ KMS_KEY_VERSION_NAME: KMS_NAME.replace("/1", "/9") }, keys), /not in the key registry/);
});

test("kmsGcloudArgs derives the sign and get-public-key arguments from the resource name (the values hardcoded before)", () => {
  const args = kmsGcloudArgs(KMS_NAME);
  assert.deepEqual(args.sign, [
    "kms", "asymmetric-sign", "--version", "1", "--key", "vc-sign-ed25519",
    "--keyring", "credential-badges-issuer", "--location", "us-central1", "--project", "andamio-credentials",
  ]);
  assert.deepEqual(args.getPublicKey, [
    "kms", "keys", "versions", "get-public-key", "1",
    "--location", "us-central1", "--keyring", "credential-badges-issuer",
    "--key", "vc-sign-ed25519", "--project", "andamio-credentials",
  ]);
  assert.throws(() => kmsGcloudArgs("projects/p/keys/k"), /not a CryptoKeyVersion resource name/);
});

test("statusListBit is bounded to the key-version region: 63 is the last usable bit, 64 is reserved zero and refused", () => {
  assert.equal(parseKeyRegistry(registryOf(entry({ statusListBit: 63 })))[0].statusListBit, 63);
  assert.throws(() => parseKeyRegistry(registryOf(entry({ statusListBit: 64 }))), /statusListBit/);
  assert.equal(KEY_VERSION_REGION_END, 64);
});

// Withdrawal: a compromised key is marked `revoked` (an ISO dateTime). It stays
// a registered list, but it never signs and is left out of did.json.
const WITHDRAWN_AT = "2026-12-14T09:30:00Z";
const second = {
  kmsKeyVersionName: KMS_NAME.replace("/1", "/2"),
  fragment: "key-2026-08",
  statusListFile: "status/key-epoch-2026-08.json",
  statusListBit: 1,
  epochStart: "2026-08-01T00:00:00Z",
  publicKeyMultibase: "z6MkwVZi8ffxScv21qvgyeQeXdJcvVQz2f8SBN5tnEn6SHiX",
};

test("parse accepts a withdrawn entry that is not the last, keeps its revoked instant and its registered list", () => {
  const keys = parseKeyRegistry(registryOf(entry({ revoked: WITHDRAWN_AT }), second));
  assert.equal(keys[0].revoked, WITHDRAWN_AT);
  assert.equal(keys[0].statusListFile, "status/key-epoch-2026-07.json");
  assert.equal(keys[0].statusListBit, 0);
  assert.equal(keys[1].revoked, undefined, "a published key carries no revoked field");
});

test("parse refuses a withdrawn entry that is the last (active) key", () => {
  assert.throws(
    () => parseKeyRegistry(registryOf(entry(), { ...second, epochStart: "2026-08-01T00:00:00Z", revoked: WITHDRAWN_AT })),
    /last entry.*cannot be withdrawn/,
  );
});

test("parse refuses a revoked value that is not a real UTC dateTime", () => {
  for (const revoked of ["2026-12-14", "yesterday", "2026-12-14T09:30:00+02:00", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", ""]) {
    assert.throws(() => parseKeyRegistry(registryOf(entry({ revoked }), second)), /revoked/, revoked);
  }
});

test("activeKeyFromEnv refuses a withdrawn key, whatever the registry says about it", () => {
  const keys = parseKeyRegistry(registryOf(entry({ revoked: WITHDRAWN_AT }), second));
  assert.throws(() => activeKeyFromEnv({ KMS_KEY_VERSION_NAME: KMS_NAME }, keys), /withdrawn.*must not sign/);
  assert.equal(activeKeyFromEnv({ KMS_KEY_VERSION_NAME: second.kmsKeyVersionName }, keys).fragment, "key-2026-08");
});

test("assertSignable refuses a withdrawn key and passes a published one (makeKmsSigner calls it before any KMS use)", () => {
  const [withdrawn, published] = parseKeyRegistry(registryOf(entry({ revoked: WITHDRAWN_AT }), second));
  assert.throws(() => assertSignable(withdrawn), /withdrawn.*must not sign/);
  assert.equal(assertSignable(published), published);
});
