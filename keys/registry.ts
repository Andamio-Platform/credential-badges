// Key registry: the one place that maps a KMS key version to its did.json
// fragment, its status-list file and bit, and its committed public key.
//
// The issuer service and the operator signing tools both read keys/registry.json
// through this module. A key version is identified by its full CryptoKeyVersion
// resource name (the value of KMS_KEY_VERSION_NAME). Node-native TypeScript
// (type stripping): no enums, namespaces or parameter properties.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const KEY_REGISTRY_FILE = path.join(HERE, "registry.json");

// The issuer's DID and the origin its status lists and did.json are served from.
export const ISSUER_DID = "did:web:credentials.andamio.io";
export const STATUS_LIST_ORIGIN = "https://credentials.andamio.io";

// Bits 0..63 of a status list are the key-version region. Higher positions are
// reserved zero forever, so a key owns a bit in this region or none at all. The
// key-compromise kill-switch (tools/flip-status-bit.ts) only operates inside it.
export const KEY_VERSION_REGION_END = 64;

const KMS_VERSION_NAME_RE =
  /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+\/cryptoKeyVersions\/[^/]+$/;
const FRAGMENT_RE = /^[A-Za-z0-9._-]+$/;
const STATUS_FILE_RE = /^status\/[A-Za-z0-9._-]+\.json$/;
const MULTIBASE_BASE58BTC_RE = /^z[1-9A-HJ-NP-Za-km-z]+$/;
const EPOCH_START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface KeyEntry {
  /** Full CryptoKeyVersion resource name (the KMS_KEY_VERSION_NAME value). */
  kmsKeyVersionName: string;
  /** did.json verificationMethod fragment, e.g. "key-2026-07". */
  fragment: string;
  /** Repo-relative path of the key's status list, e.g. "status/key-epoch-2026-07.json". */
  statusListFile: string;
  /** Bit position this key owns in its status list. */
  statusListBit: number;
  /** The key's epoch start (ISO instant, UTC). Dates the validFrom of the list
   *  this key COVERS and the proof of anything this key SIGNS. A stated
   *  constant, never a wall-clock reading, so re-signs are byte-stable. */
  epochStart: string;
  /** Committed public key, multibase base58btc (same value as did.json). */
  publicKeyMultibase: string;
  /** Set when the key is withdrawn (compromised): the UTC instant it was revoked
   *  (xsd:dateTime, W3C Controlled Identifiers `revoked`). A withdrawn key never
   *  signs and gen-did-json leaves it out of did.json; its status list stays
   *  registered and is re-signed by another published key. Absent for a published key. */
  revoked?: string;
}

export class KeyRegistryError extends Error {}

function fail(msg: string): never {
  throw new KeyRegistryError(`key registry: ${msg}`);
}

function requireString(obj: any, field: string, where: string, re: RegExp, what: string): string {
  const v = obj[field];
  if (typeof v !== "string" || !re.test(v)) {
    fail(`${where} ${field} must be ${what}, got ${JSON.stringify(v)}`);
  }
  return v;
}

/** Reads a required UTC instant field (YYYY-MM-DDTHH:MM:SSZ) that names a real
 *  calendar time: 2026-02-30T00:00:00Z matches the pattern and is refused here. */
function requireUtcInstant(obj: any, field: string, where: string): string {
  const v = requireString(obj, field, where, EPOCH_START_RE, "an ISO-8601 UTC instant (YYYY-MM-DDTHH:MM:SSZ)");
  if (Number.isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0, 19) + "Z" !== v) {
    fail(`${where} ${field} is not a real instant: ${v}`);
  }
  return v;
}

/** True when the key is withdrawn: it signs nothing and did.json leaves it out. */
export function isWithdrawn(key: Pick<KeyEntry, "revoked">): boolean {
  return key.revoked !== undefined;
}

/** Validates a parsed registry document and returns its entries. */
export function parseKeyRegistry(doc: unknown): KeyEntry[] {
  const list = (doc as any)?.keys;
  if (!Array.isArray(list) || list.length === 0) {
    fail("the document must hold at least one key under \"keys\"");
  }
  const names = new Set<string>();
  const fragments = new Set<string>();
  const files = new Set<string>();
  let previousEpoch: string | undefined;
  const entries = list.map((raw: any, i: number): KeyEntry => {
    const where = `keys[${i}]:`;
    if (typeof raw !== "object" || raw === null) fail(`${where} must be an object`);
    for (const field of ["kmsKeyVersionName", "fragment", "statusListFile", "statusListBit", "epochStart", "publicKeyMultibase"]) {
      if (!(field in raw)) fail(`${where} missing field ${field}`);
    }
    const entry: KeyEntry = {
      kmsKeyVersionName: requireString(raw, "kmsKeyVersionName", where, KMS_VERSION_NAME_RE, "a CryptoKeyVersion resource name"),
      fragment: requireString(raw, "fragment", where, FRAGMENT_RE, "a URL-safe fragment"),
      statusListFile: requireString(raw, "statusListFile", where, STATUS_FILE_RE, "a path under status/ ending in .json"),
      statusListBit: raw.statusListBit,
      epochStart: requireUtcInstant(raw, "epochStart", where),
      publicKeyMultibase: requireString(raw, "publicKeyMultibase", where, MULTIBASE_BASE58BTC_RE, "multibase base58btc (z-prefixed)"),
    };
    if ("revoked" in raw) entry.revoked = requireUtcInstant(raw, "revoked", where);
    const bit = entry.statusListBit;
    if (!Number.isInteger(bit) || bit < 0 || bit >= KEY_VERSION_REGION_END) {
      fail(`${where} statusListBit must be an integer in [0, ${KEY_VERSION_REGION_END}) (the key-version region), got ${JSON.stringify(bit)}`);
    }
    if (names.has(entry.kmsKeyVersionName)) fail(`${where} duplicate kmsKeyVersionName`);
    if (fragments.has(entry.fragment)) fail(`${where} duplicate fragment ${entry.fragment}`);
    // One list per key: a list's validFrom and proof date come from its key.
    if (files.has(entry.statusListFile)) fail(`${where} duplicate statusListFile ${entry.statusListFile} (one list per key)`);
    // Registry order is publish order (did.json lists keys in this order).
    if (previousEpoch !== undefined && entry.epochStart <= previousEpoch) {
      fail(`${where} epochStart ${entry.epochStart} must be later than the previous key's ${previousEpoch} (keys are listed oldest first)`);
    }
    names.add(entry.kmsKeyVersionName);
    fragments.add(entry.fragment);
    files.add(entry.statusListFile);
    previousEpoch = entry.epochStart;
    return entry;
  });
  // The last entry is the active key (publish order, oldest first); the key that
  // signs now is never withdrawn. Publish its replacement first, then withdraw it.
  const last = entries.length - 1;
  if (isWithdrawn(entries[last])) {
    fail(`keys[${last}] is the last entry, the active key, and cannot be withdrawn; publish its replacement after it first`);
  }
  return entries;
}

/** Reads and validates the registry file. Throws KeyRegistryError when invalid. */
export function loadKeyRegistry(file: string = KEY_REGISTRY_FILE): KeyEntry[] {
  return parseKeyRegistry(JSON.parse(readFileSync(file, "utf8")));
}

/** Refuses a withdrawn key. Every signing path resolves its key through here or
 *  through activeKeyFromEnv, so a withdrawal holds even before did.json is regenerated. */
export function assertSignable(key: KeyEntry): KeyEntry {
  if (isWithdrawn(key)) {
    throw new KeyRegistryError(
      `${verificationMethodId(key)} was withdrawn (revoked ${key.revoked}) and must not sign; sign with a published key (signing/README.md)`,
    );
  }
  return key;
}

/** The entry for a KMS key version name. Unknown names are a hard error. */
export function findKeyByKmsName(keys: readonly KeyEntry[], kmsKeyVersionName: string): KeyEntry {
  const hit = keys.find((k) => k.kmsKeyVersionName === kmsKeyVersionName);
  if (!hit) {
    fail(`KMS key version ${kmsKeyVersionName} is not in the key registry (${KEY_REGISTRY_FILE}); add it there before using it`);
  }
  return hit;
}

/** The did.json verificationMethod id a key signs as. */
export function verificationMethodId(entry: KeyEntry): string {
  return `${ISSUER_DID}#${entry.fragment}`;
}

/** The public URL of a key's status list. */
export function statusListUrl(entry: KeyEntry): string {
  return `${STATUS_LIST_ORIGIN}/${entry.statusListFile}`;
}

/** The signing key the process is configured for: KMS_KEY_VERSION_NAME, resolved
 *  through the registry. Required by the issuer and the operator tools alike, in
 *  every mode (a local run still names the key whose status entry it emits). */
export function activeKeyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  keys: readonly KeyEntry[] = loadKeyRegistry(),
): KeyEntry {
  const name = env.KMS_KEY_VERSION_NAME;
  if (!name) {
    throw new KeyRegistryError(
      "KMS_KEY_VERSION_NAME is required (full CryptoKeyVersion resource name; it must be in keys/registry.json)",
    );
  }
  return assertSignable(findKeyByKmsName(keys, name));
}

/** gcloud arguments for a key version, derived from its resource name. */
export function kmsGcloudArgs(kmsKeyVersionName: string): { sign: string[]; getPublicKey: string[] } {
  const m = /^projects\/([^/]+)\/locations\/([^/]+)\/keyRings\/([^/]+)\/cryptoKeys\/([^/]+)\/cryptoKeyVersions\/([^/]+)$/
    .exec(kmsKeyVersionName);
  if (!m) fail(`${kmsKeyVersionName} is not a CryptoKeyVersion resource name`);
  const [, project, location, keyring, key, version] = m;
  return {
    sign: [
      "kms", "asymmetric-sign", "--version", version, "--key", key,
      "--keyring", keyring, "--location", location, "--project", project,
    ],
    getPublicKey: [
      "kms", "keys", "versions", "get-public-key", version,
      "--location", location, "--keyring", keyring, "--key", key, "--project", project,
    ],
  };
}
