// Signs one key-epoch status list credential: the list named by --list, signed
// by the key named by KMS_KEY_VERSION_NAME. Usage and the run procedure are in
// signing/README.md (Status list section).
//
// Each list covers ONE key (its registry entry: statusListFile, statusListBit,
// epochStart). Any published key may sign any list, so the two are independent
// arguments:
//
//   --list    the covered key's fragment (e.g. key-2026-12). Required, no default.
//   KMS_KEY_VERSION_NAME  the signing key. Must be in keys/registry.json AND
//                         published in the committed .well-known/did.json.
//
// Per run:
//   1. The signing key is registry-resolved and published (committed did.json).
//   2. checkAnchor() — the gate; a failure exits before any KMS call.
//   3. --signer kms: context cache cleared, the KMS public key pinned to the
//      registry and the committed did.json, and to the live did.json when that
//      already publishes the key (resolveKeyPin). Exactly ONE
//      `gcloud kms asymmetric-sign`; the proof is verified against wherever the
//      key was pinned (a key new in this change: the committed did.json, which
//      ships in the same deploy); the list is written atomically to the covered
//      list's statusListFile.
//      --signer local: an ephemeral Ed25519 key bound to the signing key's
//      verificationMethod, verified against the committed did.json with that one
//      entry swapped; the list goes to --out (never under status/). No KMS.
//   4. Every run that reached a signer writes a transcript (see status-list-run.ts).
//
// Determinism: validFrom = the COVERED key's epochStart; proof.created = the
// SIGNING key's epochStart; encodedList is carried forward from the committed
// file when its bits are unchanged (status-list.ts reusableEncodedList), so a
// re-sign never changes the unsigned content.

import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkAnchor } from "./check-anchor.ts";
import {
  activeKeyFromEnv,
  loadKeyRegistry,
  verificationMethodId,
  type KeyEntry,
} from "../keys/registry.ts";
import {
  makeDocumentLoader,
  clearContextCache,
  fetchLiveDidDocument,
  ISSUER_DID,
} from "./document-loader.ts";
import { buildStatusListCredential, reusableEncodedList } from "./status-list.ts";
import {
  assertKeyPublished,
  parseSignStatusListArgs,
  refuseStatusOutPath,
  renderRunTranscript,
  resolveKeyPin,
  transcriptFileName,
  type KeyPinSource,
  type StatusSignerMode,
} from "./status-list-run.ts";
import {
  kmsPublicKeyMultibase,
  makeKmsSigner,
  issueWith,
  verifyWith,
} from "./sign.ts";
import { rawPublicKeyToMultibase, spkiPemToRawPublicKey } from "../tools/gen-did-json.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const PUBLISHED_DID_FILE = path.join(REPO, ".well-known", "did.json");
const KMS_TRANSCRIPT_DIR = path.join(HERE, "transcripts");
const DRY_TRANSCRIPT_DIR = path.join(HERE, "out", "transcripts");

interface RawSigner {
  id: string;
  algorithm: "Ed25519";
  sign(input: { data: Uint8Array }): Promise<Uint8Array>;
}

/** An ephemeral Ed25519 signer bound to one verificationMethod id, plus the
 *  committed did.json with that one key's publicKeyMultibase swapped for the
 *  ephemeral public key. Loopback only: nothing here is published. */
export function localSignerBoundTo(vmId: string, committedDid: any): { signer: RawSigner; didDoc: any } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "pem" }).toString();
  const ephemeralMultibase = rawPublicKeyToMultibase(spkiPemToRawPublicKey(spki));
  const didDoc = structuredClone(committedDid);
  let swapped = false;
  didDoc.verificationMethod = (didDoc.verificationMethod ?? []).map((m: any) => {
    if (m.id !== vmId) return m;
    swapped = true;
    return { ...m, publicKeyMultibase: ephemeralMultibase };
  });
  if (!swapped) throw new Error(`${vmId} is not in the committed did.json`);
  return {
    signer: {
      id: vmId,
      algorithm: "Ed25519",
      async sign({ data }: { data: Uint8Array }): Promise<Uint8Array> {
        return new Uint8Array(edSign(null, Buffer.from(data), privateKey));
      },
    },
    didDoc,
  };
}

/** Builds the list for `target` and signs it with `rawSigner` (whose id names the
 *  signing key's verificationMethod). Exactly one signer call, asserted; the
 *  result is verified against `loader` before it is returned. */
export async function buildSignedStatusList(opts: {
  target: KeyEntry;
  signingKey: KeyEntry;
  rawSigner: RawSigner;
  loader: any;
  /** The committed file for this list, if any: its encodedList is reused when
   *  the bitstring is unchanged. */
  committed?: any;
}): Promise<any> {
  const built: any = buildStatusListCredential(ISSUER_DID, opts.target);
  built.credentialSubject.encodedList = reusableEncodedList(opts.committed, built.credentialSubject.encodedList);

  let calls = 0;
  const signer = {
    ...opts.rawSigner,
    async sign(input: { data: Uint8Array }) {
      calls += 1;
      if (calls > 1) throw new Error("status-list signing attempted a SECOND signer call — aborting");
      return opts.rawSigner.sign(input);
    },
  };
  // The proof is dated to the SIGNING key's epoch; the list's validFrom (inside
  // `built`) is the COVERED key's epoch.
  const signed: any = await issueWith(structuredClone(built), signer, opts.loader, opts.signingKey.epochStart);
  if (calls !== 1) {
    throw new Error(`expected exactly 1 signer call, saw ${calls} — refusing to write an artifact`);
  }
  await verifyWith(signed, opts.loader); // no credentialStatus on a list itself
  if (!Array.isArray(signed.proof)) signed.proof = [signed.proof];
  return signed;
}

async function writeNewFile(file: string, contents: string): Promise<void> {
  // "wx": a transcript is never overwritten, so each run keeps its own record.
  await fs.writeFile(file, contents, { flag: "wx" });
}

async function main() {
  const args = parseSignStatusListArgs(process.argv.slice(2));
  const registry = loadKeyRegistry();
  const target = registry.find((k) => k.fragment === args.list);
  if (!target) {
    throw new Error(`--list ${args.list} is not a fragment in keys/registry.json (${registry.map((k) => k.fragment).join(", ")})`);
  }
  const signingKey = activeKeyFromEnv(process.env, registry);
  const committedDid = JSON.parse(readFileSync(PUBLISHED_DID_FILE, "utf8"));
  assertKeyPublished(signingKey, committedDid);

  const mode: StatusSignerMode = args.signer;
  const outFile = mode === "kms"
    ? path.join(REPO, target.statusListFile)
    : refuseStatusOutPath(args.out as string, process.cwd(), REPO);
  const outDir = path.dirname(outFile);
  if (!(await fs.stat(outDir).catch(() => null))?.isDirectory()) {
    throw new Error(`output directory ${outDir} does not exist — refusing to sign`);
  }

  if (mode === "kms") {
    await clearContextCache();
    console.log("context cache cleared — all documents fetched fresh this run");
  }

  // THE GATE: zero KMS calls unless the live on-chain anchor check passes. It
  // runs for local runs too, so every entrypoint keeps the same invariant.
  const anchor = await checkAnchor();
  console.log(`anchor gate PASSED: ${anchor.courseId}.${anchor.sltHash} (tx ${anchor.claimTxHash})`);

  const committedPath = path.join(REPO, target.statusListFile);
  const committed = existsSync(committedPath) ? JSON.parse(readFileSync(committedPath, "utf8")) : undefined;

  const vmId = verificationMethodId(signingKey);
  let rawSigner: RawSigner;
  let loader: any;
  let keyPin: KeyPinSource | undefined;
  if (mode === "kms") {
    const kmsMultibase = kmsPublicKeyMultibase(signingKey);
    keyPin = resolveKeyPin({
      key: signingKey,
      vmId,
      kmsMultibase,
      committedDid,
      liveDid: await fetchLiveDidDocument(),
    });
    console.log(`key pin OK: KMS ${signingKey.kmsKeyVersionName} == registry == ${keyPin} ${vmId} (${kmsMultibase})`);
    rawSigner = makeKmsSigner(signingKey);
    // In-sign and post-sign checks resolve the key from where it was pinned.
    // A key new in this change is verified against the committed did.json,
    // which ships in the same deploy as the lists it signs.
    loader = keyPin === "live did.json"
      ? makeDocumentLoader()
      : makeDocumentLoader({
        [ISSUER_DID]: committedDid,
        [vmId]: {
          "@context": "https://w3id.org/security/multikey/v1",
          ...committedDid.verificationMethod.find((m: any) => m.id === vmId),
        },
      });
  } else {
    const local = localSignerBoundTo(vmId, committedDid);
    rawSigner = local.signer;
    const localVm = local.didDoc.verificationMethod.find((m: any) => m.id === vmId);
    loader = makeDocumentLoader({
      [ISSUER_DID]: local.didDoc,
      [vmId]: { "@context": "https://w3id.org/security/multikey/v1", ...localVm },
    });
  }

  // Count every signer call at the seam, so the transcript records calls even
  // when the run fails after one.
  let seamCalls = 0;
  const counted: RawSigner = {
    id: rawSigner.id,
    algorithm: rawSigner.algorithm,
    async sign(input) {
      seamCalls += 1;
      return rawSigner.sign(input);
    },
  };

  const startedAt = new Date().toISOString();
  let signed: any;
  let body: string | undefined;
  let outcome = "FAILED before an artifact was written (see stderr)";
  // The artifact is staged next to its target and moved into place only after
  // its transcript is written, so status/ never holds an untranscribed list.
  const tmp = `${outFile}.tmp-${process.pid}`;
  try {
    signed = await buildSignedStatusList({ target, signingKey, rawSigner: counted, loader, committed });
    body = JSON.stringify(signed, null, 2) + "\n";
    await fs.writeFile(tmp, body);
    outcome = "OK";
  } finally {
    if (seamCalls > 0) {
      const dir = mode === "kms" ? KMS_TRANSCRIPT_DIR : DRY_TRANSCRIPT_DIR;
      const transcript = path.join(dir, transcriptFileName(mode, target.fragment, signingKey.fragment, startedAt));
      const reused = signed !== undefined && committed !== undefined
        && signed.credentialSubject.encodedList === committed.credentialSubject.encodedList;
      const record = fs.mkdir(dir, { recursive: true }).then(() => writeNewFile(transcript, renderRunTranscript({
        mode,
        keyPin,
        list: target,
        signingKey,
        startedAt,
        kmsCalls: seamCalls,
        outcome,
        artifactSha256: outcome === "OK" ? createHash("sha256").update(body as string).digest("hex") : undefined,
        proofValue: signed?.proof?.[0]?.proofValue,
        created: signed?.proof?.[0]?.created,
        encodedListSource: reused ? "reused committed bytes" : "built",
      })));
      if (outcome === "OK") {
        // A run that signed must be transcribed before its artifact is placed.
        await record.catch(async (e) => {
          await fs.rm(tmp, { force: true });
          throw e;
        });
        console.log(`transcript: ${path.relative(REPO, transcript)}`);
      } else {
        // The run already failed: report a transcript failure without
        // replacing the signing error that is propagating.
        await record.then(
          () => console.log(`transcript: ${path.relative(REPO, transcript)}`),
          (e) => console.error(`TRANSCRIPT NOT WRITTEN (${transcript}): ${(e as Error).message}`),
        );
      }
    }
    if (outcome !== "OK") await fs.rm(tmp, { force: true });
  }
  await fs.rename(tmp, outFile).catch(async (e) => {
    await fs.rm(tmp, { force: true });
    throw new Error(`artifact not placed at ${outFile} (its transcript says OK; discard that transcript): ${(e as Error).message}`);
  });

  console.log(`${mode === "kms" ? `KMS SIGN + VERIFY OK (key pinned to ${keyPin})` : "LOCAL SIGN + LOOPBACK VERIFY OK (dry run, not production)"}`);
  console.log(`list:                 ${target.statusListFile} (covers ${target.fragment}, bit ${target.statusListBit})`);
  console.log(`proof.verificationMethod = ${signed.proof[0].verificationMethod}`);
  console.log(`proof.created            = ${signed.proof[0].created}`);
  console.log(`proof.proofValue         = ${signed.proof[0].proofValue}`);
  console.log(`wrote ${outFile}`);
  if (mode === "kms") {
    console.log(`next: shasum -a 256 ${target.statusListFile}  (paste into COMMITTED_STATUS_FILE_SHA256["${target.fragment}"] in status-list.test.ts)`);
  }
}

// Guarded: importing this module (the dep-tests do) must never run a signing run.
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main().catch((e) => {
    console.error(String(e?.stack ?? e));
    process.exit(1);
  });
}
