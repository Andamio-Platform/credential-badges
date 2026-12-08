// TEST-ONLY signer from a committed Ed25519 seed. Lives under test/ so the
// production image (which copies only issuer-service/src/) never carries a
// signer built from a caller-supplied seed. The seeds are the public material
// in tools/test-fixtures/ and must never sign anything real.

import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";

import { rawPublicKeyToMultibase, spkiPemToRawPublicKey } from "../../tools/gen-did-json.ts";
import type { RawSigner } from "../src/signer.ts";

// PKCS#8 DER prefix of an Ed25519 private key; the 32-byte seed follows it.
const ED25519_PKCS8_PREFIX_HEX = "302e020100300506032b657004220420";

export interface SeededSigner {
  signer: RawSigner;
  /** The verificationMethod id this signer signs as: `${controller}#${fragment}`. */
  id: string;
  publicKeyMultibase: string;
}

export function makeSeededSigner(controller: string, fragment: string, seedHex: string): SeededSigner {
  const seed = Buffer.from(seedHex, "hex");
  if (seed.length !== 32) throw new Error(`Ed25519 seed must be 32 bytes, got ${seed.length}`);
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from(ED25519_PKCS8_PREFIX_HEX, "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  const spkiPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  const publicKeyMultibase = rawPublicKeyToMultibase(spkiPemToRawPublicKey(spkiPem));
  const id = `${controller}#${fragment}`;
  return {
    id,
    publicKeyMultibase,
    signer: {
      id,
      algorithm: "Ed25519",
      async sign({ data }: { data: Uint8Array }): Promise<Uint8Array> {
        return new Uint8Array(edSign(null, Buffer.from(data), privateKey));
      },
    },
  };
}
