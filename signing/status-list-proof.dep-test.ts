// Status-list PROOF checks — needs the signing package's npm deps (npm ci), so it
// runs in the expansion-pin CI job, not the hermetic one. The hermetic shape,
// pin and bitstring checks live in status-list.test.ts.
//
// Offline: every verification resolves did:web against the COMMITTED
// .well-known/did.json (through loader overrides), never the live host, so this
// test is deploy-state-independent and makes no KMS call.
//
// What it pins:
//   1. Every registry list's committed proof verifies against the published
//      did.json (whichever published key signed it).
//   2. Any published key can sign any key's list: a list covering key B,
//      signed with test key A (committed TEST-ONLY seed, never published),
//      verifies against a multi-key DID document.
//
// The test seeds are public and must never sign anything real; they never
// appear in keys/registry.json or the committed did.json.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { loadKeyRegistry, statusListUrl } from "../keys/registry.ts";
import { makeDocumentLoader, ISSUER_DID } from "./document-loader.ts";
import { verifyWith } from "./sign.ts";
import { buildSignedStatusList } from "./sign-status-list.ts";
import { rawPublicKeyToMultibase, spkiPemToRawPublicKey } from "../tools/gen-did-json.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const REGISTRY = loadKeyRegistry();
const PUBLISHED_DID = JSON.parse(readFileSync(join(REPO, ".well-known", "did.json"), "utf8"));
const SEEDS = JSON.parse(
  readFileSync(join(REPO, "tools", "test-fixtures", "TEST-ONLY-ed25519-seeds.json"), "utf8"),
);

const MULTIKEY_CONTEXT = "https://w3id.org/security/multikey/v1";

/** A loader that resolves the given DID document (and its verification methods)
 *  and nothing else from the network: every DID lookup is served from `doc`. */
function loaderFor(doc: any) {
  const overrides: Record<string, any> = { [ISSUER_DID]: doc };
  for (const vm of doc.verificationMethod ?? []) {
    overrides[vm.id] = { "@context": MULTIKEY_CONTEXT, ...vm };
  }
  return makeDocumentLoader(overrides);
}

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** An Ed25519 signer from a TEST-ONLY 32-byte seed, on the raw-bytes seam the
 *  KMS signer uses (PureEdDSA over the data bytes). */
function seededSigner(id: string, seedHex: string) {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seedHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const publicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  return {
    publicKeyMultibase: rawPublicKeyToMultibase(spkiPemToRawPublicKey(publicKeyPem)),
    signer: {
      id,
      algorithm: "Ed25519" as const,
      async sign({ data }: { data: Uint8Array }): Promise<Uint8Array> {
        return new Uint8Array(edSign(null, Buffer.from(data), privateKey));
      },
    },
  };
}

function didDocWith(keys: { fragment: string; publicKeyMultibase: string }[]) {
  return {
    "@context": ["https://www.w3.org/ns/did/v1", MULTIKEY_CONTEXT],
    id: ISSUER_DID,
    verificationMethod: keys.map((k) => ({
      id: `${ISSUER_DID}#${k.fragment}`,
      type: "Multikey",
      controller: ISSUER_DID,
      publicKeyMultibase: k.publicKeyMultibase,
    })),
    assertionMethod: keys.map((k) => `${ISSUER_DID}#${k.fragment}`),
  };
}

const testA = SEEDS.keys.find((k: any) => k.fragment === "test-key-a");
const testB = SEEDS.keys.find((k: any) => k.fragment === "test-key-b");

for (const key of REGISTRY) {
  test(`${key.fragment}: the committed ${key.statusListFile} verifies against the published did.json`, async () => {
    const signed = JSON.parse(readFileSync(join(REPO, key.statusListFile), "utf8"));
    await verifyWith(signed, loaderFor(PUBLISHED_DID));
  });
}

test("any published key can sign any key's list: test key A signs the key-2026-12 list, verified against a multi-key DID document", async () => {
  // Test key A is published under the key-2026-07 fragment in THIS test-only DID
  // document; test key B under key-2026-12. The list covers key-2026-12 (its
  // bit, its URL, its epoch) and is signed under key-2026-07's verification method.
  const keyA = seededSigner(`${ISSUER_DID}#key-2026-07`, testA.seedHex);
  const keyB = seededSigner(`${ISSUER_DID}#key-2026-12`, testB.seedHex);
  const multiKeyDoc = didDocWith([
    { fragment: "key-2026-07", publicKeyMultibase: keyA.publicKeyMultibase },
    { fragment: "key-2026-12", publicKeyMultibase: keyB.publicKeyMultibase },
  ]);
  const target = REGISTRY.find((k) => k.fragment === "key-2026-12")!;
  const signingKey = REGISTRY.find((k) => k.fragment === "key-2026-07")!;

  const signed: any = await buildSignedStatusList({
    target,
    signingKey,
    rawSigner: keyA.signer,
    loader: loaderFor(multiKeyDoc),
  });

  assert.equal(signed.id, statusListUrl(target));
  assert.equal(signed.validFrom, target.epochStart, "validFrom dates the COVERED key");
  assert.equal(signed.proof[0].verificationMethod, `${ISSUER_DID}#key-2026-07`, "signed by the SIGNING key");
  assert.equal(signed.proof[0].created, signingKey.epochStart, "proof.created dates the SIGNING key");
  await verifyWith(signed, loaderFor(multiKeyDoc));

  // Negative: the same proof must not verify when the published key under that
  // fragment is someone else's.
  const wrongDoc = didDocWith([
    { fragment: "key-2026-07", publicKeyMultibase: keyB.publicKeyMultibase },
    { fragment: "key-2026-12", publicKeyMultibase: keyB.publicKeyMultibase },
  ]);
  await assert.rejects(() => verifyWith(signed, loaderFor(wrongDoc)), /post-sign verification FAILED/);
});

test("the signer seam is invoked exactly once per list build", async () => {
  const keyA = seededSigner(`${ISSUER_DID}#key-2026-07`, testA.seedHex);
  let calls = 0;
  const counting = {
    ...keyA.signer,
    async sign(input: { data: Uint8Array }) {
      calls += 1;
      return keyA.signer.sign(input);
    },
  };
  const doc = didDocWith([{ fragment: "key-2026-07", publicKeyMultibase: keyA.publicKeyMultibase }]);
  await buildSignedStatusList({
    target: REGISTRY[0],
    signingKey: REGISTRY[0],
    rawSigner: counting,
    loader: loaderFor(doc),
  });
  assert.equal(calls, 1);
});
