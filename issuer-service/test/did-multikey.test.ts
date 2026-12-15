// Multi-key did.json: a credential signed with each published key verifies
// against the document by verificationMethod id, and a signature made with one
// key cannot pass as another key's id. Hermetic: the signing keys are the
// committed TEST-ONLY seeds in tools/test-fixtures/ (never published, never in
// keys/registry.json); the real-key check reads the committed
// signing/signed-credential.json (key-2026-07) and the committed did.json.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildDidDocument } from "../../tools/gen-did-json.ts";
import { makeSeededSigner, type SeededSigner } from "./seeded-signer.ts";
import { makeDocumentLoader } from "../src/document-loader.ts";
import { issueWith, verifyWith } from "../src/issue.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..", "..");
const TEST_SEEDS = path.join(REPO, "tools", "test-fixtures", "TEST-ONLY-ed25519-seeds.json");
const COMMITTED_DID = path.join(REPO, ".well-known", "did.json");
const SIGNED_CREDENTIAL = path.join(REPO, "signing", "signed-credential.json");

const CREATED = "2026-12-01T00:00:00Z";
const passStatus = async () => ({ verified: true });

const testSet = JSON.parse(readFileSync(TEST_SEEDS, "utf8"));

// The multi-key document is built by the same buildDidDocument production uses.
function testDocument() {
  const signers: SeededSigner[] = testSet.keys.map((k: any) => makeSeededSigner(testSet.controller, k.fragment, k.seedHex));
  const doc = buildDidDocument(
    testSet.keys.map((k: any, i: number) => ({
      fragment: k.fragment,
      publicKeyMultibase: signers[i].publicKeyMultibase,
    })),
    testSet.controller,
  );
  return { signers, doc };
}

// Serves the DID document and each verificationMethod from the document, the
// way the issuer's loader serves its own did:web document.
function loaderFor(doc: any) {
  const overrides: Record<string, any> = { [doc.id]: doc };
  for (const vm of doc.verificationMethod) {
    overrides[vm.id] = { "@context": "https://w3id.org/security/multikey/v1", ...vm };
  }
  return makeDocumentLoader({ didDocument: doc, overrides });
}

function testCredential(issuer: string) {
  return {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiableCredential"],
    issuer,
    validFrom: CREATED,
    credentialSubject: { id: "did:example:subject-1" },
  };
}

function proofVerificationMethod(signed: any): string {
  const proof = Array.isArray(signed.proof) ? signed.proof[0] : signed.proof;
  return proof.verificationMethod;
}

test("a credential signed with each key of the multi-key document verifies against that key's verificationMethod id", async () => {
  const { signers, doc } = testDocument();
  assert.deepEqual(
    doc.verificationMethod.map((vm: any) => vm.id),
    signers.map((s) => s.signer.id),
  );
  const loader = loaderFor(doc);
  for (const { signer } of signers) {
    const signed = await issueWith(testCredential(testSet.controller), signer, loader, CREATED);
    assert.equal(proofVerificationMethod(signed), signer.id);
    await verifyWith(signed, loader, passStatus);
  }
});

test("a signature made with key A but claiming key B's verificationMethod id fails to verify", async () => {
  const { signers, doc } = testDocument();
  const loader = loaderFor(doc);
  const claimsB = { ...signers[0].signer, id: signers[1].signer.id };
  const signed = await issueWith(testCredential(testSet.controller), claimsB, loader, CREATED);
  assert.equal(proofVerificationMethod(signed), signers[1].signer.id);
  await assert.rejects(verifyWith(signed, loader, passStatus), /post-sign verification FAILED/);
});

test("the signed key-2026-07 credential verifies against the committed multi-key did.json", async () => {
  const did = JSON.parse(readFileSync(COMMITTED_DID, "utf8"));
  const signed = JSON.parse(readFileSync(SIGNED_CREDENTIAL, "utf8"));
  assert.equal(proofVerificationMethod(signed), "did:web:credentials.andamio.io#key-2026-07");
  assert.ok(
    did.verificationMethod.some((vm: any) => vm.id === proofVerificationMethod(signed)),
    "committed did.json publishes the proof's key",
  );
  await verifyWith(signed, makeDocumentLoader({ didDocument: did }), passStatus);
});
