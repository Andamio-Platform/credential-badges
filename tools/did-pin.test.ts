// KEY-PIN INVARIANT — the drift guard.
//
// The committed `.well-known/did.json` MUST publish exactly the pinned public
// key for every key it lists, by fragment. If a committed key is ever wrong or
// silently rotated, this test goes RED — a loud CI failure instead of a silent
// verification break for every credential.
//
// Scope of the CI check: this is a SELF-CONSISTENCY guard. In CI it proves the
// committed did.json decodes to the pinned constants (PINNED_RAW_HEX, one per
// fragment) and matches keys/registry.json — it does NOT re-read live KMS (the
// CI/CD SA has no cloudkms.publicKeyViewer grant). So CI catches repo-internal
// drift (a bad edit to did.json or the registry), not a live key rotation.
// Opt-in live check: set KMS_LIVE_PIN=1 with an authed gcloud to re-fetch the
// active key (KMS_KEY_VERSION_NAME).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  multibaseToRawPublicKey,
  rawPublicKeyToMultibase,
  spkiPemToRawPublicKey,
} from "./gen-did-json.ts";
import {
  activeKeyFromEnv,
  kmsGcloudArgs,
  loadKeyRegistry,
} from "../keys/registry.ts";

const DID = "did:web:credentials.andamio.io";

// Ground truth, raw 32 bytes per published fragment. key-2026-07 was verified
// live 2026-07-10 (KMS vc-sign-ed25519 v1); key-2026-12 is the europe-west4 key.
const PINNED_RAW_HEX: Record<string, string> = {
  "key-2026-07": "318d54e79ed163967f189e649abbcd2241dc64bf6cbfe98d7c3b1a60fed55014",
  "key-2026-12": "fd2dd00cbe47a17a95e1e7409886ac6cbf7da0f6c93d67f0059d1f1d4c9ff0c0",
};

// The fixed publish order: chronological registry order.
const PUBLISHED_ORDER = ["key-2026-07", "key-2026-12"];

const DID_JSON_PATH = fileURLToPath(
  new URL("../.well-known/did.json", import.meta.url),
);

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function readCommittedDoc(): any {
  return JSON.parse(readFileSync(DID_JSON_PATH, "utf8"));
}

function fragmentOf(id: string): string {
  return id.slice(id.indexOf("#") + 1);
}

// The invariant, as a reusable assertion so we can prove it BOTH passes on the
// committed doc AND throws on a drifted one. Every published key is checked by
// its fragment, never by its position.
function assertPinnedKeys(doc: any): void {
  assert.ok(Array.isArray(doc.verificationMethod), "did.json has no verificationMethod list");
  const published = doc.verificationMethod.map((vm: any) => fragmentOf(vm.id)).sort();
  assert.deepEqual(published, Object.keys(PINNED_RAW_HEX).sort(), "published fragments differ from the pinned set");
  for (const vm of doc.verificationMethod) {
    assert.equal(vm.type, "Multikey");
    const fragment = fragmentOf(vm.id);
    const raw = multibaseToRawPublicKey(vm.publicKeyMultibase);
    assert.equal(
      hex(raw),
      PINNED_RAW_HEX[fragment],
      `committed publicKeyMultibase for #${fragment} does NOT match its pinned key`,
    );
  }
}

test("committed did.json publishes exactly the pinned keys, each by fragment", () => {
  assertPinnedKeys(readCommittedDoc());
});

test("verificationMethod and assertionMethod list every key in the fixed chronological order", () => {
  const doc = readCommittedDoc();
  const ids = PUBLISHED_ORDER.map((f) => `${DID}#${f}`);
  assert.deepEqual(doc.verificationMethod.map((vm: any) => vm.id), ids);
  assert.deepEqual(doc.assertionMethod, ids);
});

test("identifiers are internally consistent for every key", () => {
  const doc = readCommittedDoc();
  assert.equal(doc.id, DID);
  for (const vm of doc.verificationMethod) {
    assert.equal(vm.controller, DID);
  }
});

test("the published keys are the keys/registry.json entries that are not withdrawn, in registry order", () => {
  const doc = readCommittedDoc();
  const registry = loadKeyRegistry().filter((k) => k.revoked === undefined);
  assert.deepEqual(doc.verificationMethod.map((vm: any) => fragmentOf(vm.id)), registry.map((k) => k.fragment));
  for (const key of registry) {
    const vm = doc.verificationMethod.find((m: any) => fragmentOf(m.id) === key.fragment);
    assert.equal(vm.publicKeyMultibase, key.publicKeyMultibase);
  }
});

test("the invariant catches a drifted / rotated key (guard bites)", () => {
  // Flip one byte of a pinned key, re-encode, and confirm the pin check fails.
  const drifted = new Uint8Array(Buffer.from(PINNED_RAW_HEX["key-2026-12"], "hex"));
  drifted[drifted.length - 1] ^= 0x01;
  const doc = readCommittedDoc();
  doc.verificationMethod[1].publicKeyMultibase = rawPublicKeyToMultibase(drifted);
  assert.throws(() => assertPinnedKeys(doc), /does NOT match its pinned key/);
});

test("the invariant catches a dropped key (guard bites)", () => {
  const doc = readCommittedDoc();
  doc.verificationMethod.pop();
  assert.throws(() => assertPinnedKeys(doc), /published fragments differ/);
});

test("live KMS re-fetch matches the committed key of the active registry entry", { skip: !process.env.KMS_LIVE_PIN }, () => {
  const key = activeKeyFromEnv();
  const pem = execFileSync("gcloud", kmsGcloudArgs(key.kmsKeyVersionName).getPublicKey, { encoding: "utf8" });
  assert.equal(hex(spkiPemToRawPublicKey(pem)), PINNED_RAW_HEX[key.fragment]);
});
