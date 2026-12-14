// Production entrypoint. Wires the real dependencies, runs the fail-closed
// startup drift check, and only then opens the listener.
//
// Modes:
//   SIGNER_MODE=kms (default)  — production. Requires KMS_KEY_VERSION_NAME
//     (full CryptoKeyVersion resource name; no default is baked in) and a
//     metadata-server identity; the boot drift check proves the KMS key
//     matches the live did.json before any signing endpoint opens.
//   SIGNER_MODE=ephemeral — local runs / smoke tests. An in-process Ed25519
//     key through the same seam; the drift check against the live did.json is
//     SKIPPED (an ephemeral key can never be in the production DID document)
//     and the served credentials carry a did:example issuer. LOUDLY not
//     production.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.ts";
import { verificationMethodId, type KeyEntry } from "../../keys/registry.ts";
import { KmsSigner, makeEphemeralSigner } from "./signer.ts";
import { runStartupDriftCheck } from "./drift-check.ts";
import { createServer, type AppDeps } from "./server.ts";
import { LayeredArtifactCache, MemoryArtifactStore } from "./cache.ts";
import { emit, loadProjectIdFromMetadata, setLogProjectId } from "./log.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The active key's status list, as committed: the exact bytes the static host
// serves, read for the post-sign status check without a per-request network
// dependency. Its path comes from the key's registry entry.
const REPO_ROOT = path.join(HERE, "..", "..");

async function main(): Promise<void> {
  // Trace fields need the project id; fail-soft and bounded (see log.ts).
  setLogProjectId(await loadProjectIdFromMetadata());
  const config = loadConfig();
  // loadConfig resolved the key through the registry (unknown names refuse to boot).
  const key: KeyEntry = config.key;
  const statusListCredential = JSON.parse(readFileSync(path.join(REPO_ROOT, key.statusListFile), "utf8"));
  const cache = new LayeredArtifactCache(new MemoryArtifactStore(), null);

  let deps: AppDeps;
  if (config.signerMode === "kms") {
    const signer = new KmsSigner({
      keyVersionName: config.kmsKeyVersionName,
      verificationMethodId: verificationMethodId(key),
    });
    // FAIL-CLOSED BOOT GATE: refuses to open the listener on any drift.
    const { didDocument, didSource } = await runStartupDriftCheck({
      key,
      getOwnPublicKeyMultibase: () => signer.getPublicKeyMultibase(),
    });
    emit(
      "INFO",
      `startup drift check PASSED (did.json source: ${didSource}; key ${verificationMethodId(key)})`,
    );
    deps = {
      signer,
      key,
      didDocument,
      statusListCredential,
      fetchImpl: fetch,
      cache,
    };
  } else {
    emit(
      "WARNING",
      "SIGNER_MODE=ephemeral — NOT PRODUCTION. Credentials are signed with an in-process throwaway key and a did:example issuer; the live-did drift check is skipped.",
    );
    const ephemeral = makeEphemeralSigner();
    deps = {
      signer: ephemeral.signer,
      key,
      signerOverrides: ephemeral.overrides,
      issuerIdOverride: ephemeral.controller,
      didDocument: ephemeral.didDocument,
      statusListCredential,
      fetchImpl: fetch,
      cache,
    };
  }

  const server = createServer(deps);
  server.listen(config.port, () => {
    emit(
      "INFO",
      `credential-badges-issuer listening on :${config.port} (mode: ${config.signerMode})`,
    );
  });
}

main().catch((e) => {
  emit("CRITICAL", String((e as Error).stack ?? e));
  process.exit(1);
});
