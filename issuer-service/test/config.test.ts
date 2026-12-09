// Boot configuration: in kms mode the signing key is resolved from the key
// registry at load time, so an unregistered KMS_KEY_VERSION_NAME refuses to boot.

import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";

const KNOWN =
  "projects/andamio-credentials/locations/us-central1/keyRings/credential-badges-issuer/cryptoKeys/vc-sign-ed25519/cryptoKeyVersions/1";
const UNKNOWN = KNOWN.replace("/cryptoKeyVersions/1", "/cryptoKeyVersions/9");

test("kms mode: a registered KMS_KEY_VERSION_NAME resolves to its registry entry", () => {
  const config = loadConfig({ SIGNER_MODE: "kms", KMS_KEY_VERSION_NAME: KNOWN });
  assert.equal(config.key?.fragment, "key-2026-07");
  assert.equal(config.key?.statusListFile, "status/key-epoch-2026-07.json");
  assert.equal(config.key?.statusListBit, 0);
});

test("kms mode: an unregistered KMS_KEY_VERSION_NAME refuses to boot", () => {
  assert.throws(
    () => loadConfig({ SIGNER_MODE: "kms", KMS_KEY_VERSION_NAME: UNKNOWN }),
    /not in the key registry/,
  );
});

test("kms mode: a missing KMS_KEY_VERSION_NAME still refuses to boot", () => {
  assert.throws(() => loadConfig({ SIGNER_MODE: "kms" }), /KMS_KEY_VERSION_NAME is required/);
});

test("ephemeral mode also requires KMS_KEY_VERSION_NAME, resolved through the registry", () => {
  assert.throws(() => loadConfig({ SIGNER_MODE: "ephemeral" }), /KMS_KEY_VERSION_NAME is required/);
  assert.equal(loadConfig({ SIGNER_MODE: "ephemeral", KMS_KEY_VERSION_NAME: KNOWN }).key?.fragment, "key-2026-07");
  assert.throws(
    () => loadConfig({ SIGNER_MODE: "ephemeral", KMS_KEY_VERSION_NAME: UNKNOWN }),
    /not in the key registry/,
  );
});
