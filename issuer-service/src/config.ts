// Issuer-service configuration. Origin: spike/signer-spike (Rung 6-8.3
// hardened reference implementation) — the constants below are the spike's
// pinned production surfaces, generalized from one pinned subject to any
// registered badge.
//
// Everything trust-affecting is a build-time constant or a fail-closed env
// read — never derived from request input. The issuer DID is a fixed
// server-side constant with no fallback key/DID path.

import { findKeyByKmsName, loadKeyRegistry, type KeyEntry } from "../../keys/registry.ts";

export const ISSUER_DID = "did:web:credentials.andamio.io";
export const STATIC_HOST = "https://credentials.andamio.io";
export const DID_JSON_URL = `${STATIC_HOST}/.well-known/did.json`;
export const ANDAMIO_CONTEXT_URL = `${STATIC_HOST}/context/v1.jsonld`;
export const SCAN_URL = "https://andamioscan.io";

// The one network this deployment serves. The route's {network} segment is a
// closed trust-affecting enum; a request for the OTHER valid
// network returns 404 wrong-network, anything else is 400. Andamioscan (the
// gate's read path) indexes mainnet; a preprod deployment would point
// SCAN_URL at a preprod indexer AND need a preprod slot->time formula, so
// NETWORK stays pinned to mainnet until that exists.
export const NETWORK = "mainnet";
export const KNOWN_NETWORKS = ["mainnet", "preprod"] as const;

export type SignerMode = "kms" | "ephemeral";

export interface Config {
  port: number;
  signerMode: SignerMode;
  /**
   * Full KMS CryptoKeyVersion resource name, e.g.
   * projects/<p>/locations/<region>/keyRings/<keyring>/cryptoKeys/<key>/cryptoKeyVersions/<n>
   *
   * REQUIRED in every mode, deliberately with NO default. It must be an entry in
   * keys/registry.json, or loadConfig refuses.
   */
  kmsKeyVersionName: string;
  /** The keys/registry.json entry for kmsKeyVersionName, in every mode. */
  key: KeyEntry;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  registry: readonly KeyEntry[] = loadKeyRegistry(),
): Config {
  const signerMode = (env.SIGNER_MODE ?? "kms") as SignerMode;
  if (signerMode !== "kms" && signerMode !== "ephemeral") {
    throw new Error(`SIGNER_MODE must be "kms" or "ephemeral", got ${JSON.stringify(env.SIGNER_MODE)}`);
  }
  // Both modes name their signing key: the registry entry supplies the fragment,
  // status list and bit, so an ephemeral run emits the same status entry shape.
  const kmsKeyVersionName = env.KMS_KEY_VERSION_NAME ?? null;
  if (!kmsKeyVersionName) {
    throw new Error(
      "KMS_KEY_VERSION_NAME is required (full CryptoKeyVersion resource name; it must be in keys/registry.json)",
    );
  }
  // An unregistered key version throws here: the service never boots a signer
  // whose fragment, status list and bit it does not know.
  const key = findKeyByKmsName(registry, kmsKeyVersionName);
  return {
    port: Number(env.PORT ?? 8080),
    signerMode,
    kmsKeyVersionName,
    key,
  };
}
