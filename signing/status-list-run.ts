// Status-list signing run: the dependency-free helpers behind sign-status-list.ts.
//
// Kept apart from sign-status-list.ts so the refusals and the transcript format
// are testable hermetically (status-list-run.test.ts, no npm install). Node
// built-ins only, like status-list.ts.

import { promises as fs } from "node:fs";
import path from "node:path";

import { type KeyEntry, verificationMethodId } from "../keys/registry.ts";

export type StatusSignerMode = "kms" | "local";

export interface SignStatusListArgs {
  /** Registry fragment of the list to build, e.g. "key-2026-12". Required. */
  list: string;
  signer: StatusSignerMode;
  /** Dry-run output path (local only). Never under status/. */
  out: string | undefined;
}

const USAGE =
  "usage: sign-status-list.ts --list <fragment> --signer kms|local [--out <path>]\n" +
  "  --list    the registry fragment whose list to build (e.g. key-2026-12). No default.\n" +
  "  --signer  kms: one real KMS signature, writes the list's statusListFile.\n" +
  "            local: ephemeral key, no KMS call, writes only --out.\n" +
  "  --out     required for --signer local; refused under status/.";

/** Parses the CLI flags. Strict: unknown flags and repeated flags are refused. */
export function parseSignStatusListArgs(argv: readonly string[]): SignStatusListArgs {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!["--list", "--signer", "--out"].includes(flag)) {
      throw new Error(`unknown argument ${JSON.stringify(flag)}\n${USAGE}`);
    }
    if (values.has(flag)) throw new Error(`${flag} given more than once — refusing\n${USAGE}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} needs a value\n${USAGE}`);
    }
    values.set(flag, value);
  }

  const list = values.get("--list");
  if (!list) throw new Error(`--list is required (the registry fragment of the list to build, e.g. key-2026-12)\n${USAGE}`);

  const signer = values.get("--signer");
  if (signer !== "kms" && signer !== "local") {
    throw new Error(`--signer is required and must be kms or local\n${USAGE}`);
  }

  const out = values.get("--out");
  if (signer === "local" && out === undefined) {
    throw new Error(`--out is required for --signer local (a path outside status/)\n${USAGE}`);
  }
  if (signer === "kms" && out !== undefined) {
    throw new Error(`--out is for --signer local; a kms run writes the list its registry entry names\n${USAGE}`);
  }
  return { list, signer, out };
}

/** Resolves a dry-run output path and refuses anything under the repo's served
 *  status/ tree. Relative paths resolve against `cwd`; the served tree is always
 *  `<repo>/status/` (the directory itself included), wherever the run starts. */
export function refuseStatusOutPath(out: string, cwd: string, repo: string): string {
  const resolved = path.resolve(cwd, out);
  const served = path.resolve(repo, "status") + path.sep;
  if ((resolved + path.sep).startsWith(served)) {
    throw new Error(`--out ${resolved} is under status/ (the served tree) — a dry run must not land there`);
  }
  return resolved;
}

/** The signing key must be published in the committed did.json, under its
 *  fragment, with the same public key the registry holds. */
export function assertKeyPublished(key: KeyEntry, did: any): void {
  const id = verificationMethodId(key);
  const vm = (did?.verificationMethod ?? []).find((m: any) => m.id === id);
  if (!vm) {
    throw new Error(`${id} is not published in the committed did.json — refusing to sign with it`);
  }
  if (vm.publicKeyMultibase !== key.publicKeyMultibase) {
    throw new Error(
      `${id}: registry publicKeyMultibase ${key.publicKeyMultibase} differs from the committed did.json (${vm.publicKeyMultibase}) — refusing to sign`,
    );
  }
}

/** One transcript per run, named for the list it built and the key that signed
 *  it. The start instant is in the name, so two runs never share a file. */
export function transcriptFileName(mode: StatusSignerMode, listFragment: string, signingFragment: string, startedAt: string): string {
  const stamp = startedAt.replace(/[:.]/g, "-");
  return `status-list-${mode}-list-${listFragment}-signed-${signingFragment}-${stamp}.txt`;
}

/** Where the signing key's public key was pinned for a KMS run. */
export type KeyPinSource = "live did.json" | "committed did.json (not yet deployed)";

function vmMultibase(didDoc: any, vmId: string): string | undefined {
  return (didDoc?.verificationMethod ?? []).find((m: any) => m.id === vmId)?.publicKeyMultibase;
}

/** The KMS key pin for a status-list run. The KMS public key must equal the
 *  registry entry and the committed did.json. If the live did.json already
 *  publishes the key it must match too, and verification runs against it;
 *  if not, the key is new in this change and verification runs against the
 *  committed did.json, which ships in the same deploy as the lists. A live
 *  did.json that publishes a different key under the same id is refused. */
export function resolveKeyPin(opts: {
  key: KeyEntry;
  vmId: string;
  kmsMultibase: string;
  committedDid: unknown;
  liveDid: unknown;
}): KeyPinSource {
  const { key, vmId, kmsMultibase } = opts;
  if (kmsMultibase !== key.publicKeyMultibase) {
    throw new Error(`KMS public key ${kmsMultibase} != registry ${key.fragment} ${key.publicKeyMultibase} — refusing to sign`);
  }
  const committed = vmMultibase(opts.committedDid, vmId);
  if (committed !== kmsMultibase) {
    throw new Error(`KMS public key ${kmsMultibase} != committed did.json ${vmId} (${committed ?? "absent"}) — refusing to sign`);
  }
  const live = vmMultibase(opts.liveDid, vmId);
  if (live === undefined) return "committed did.json (not yet deployed)";
  if (live !== kmsMultibase) {
    throw new Error(`KMS public key ${kmsMultibase} != live did.json ${vmId} (${live}) — refusing to sign`);
  }
  return "live did.json";
}

export interface RunTranscript {
  mode: StatusSignerMode;
  /** KMS runs only: where the key was pinned and the proof verified. */
  keyPin?: KeyPinSource;
  list: KeyEntry;
  signingKey: KeyEntry;
  startedAt: string;
  kmsCalls: number;
  outcome: string;
  artifactSha256: string | undefined;
  proofValue: string | undefined;
  created: string | undefined;
  encodedListSource: "built" | "reused committed bytes";
}

/** The transcript text. Written by every run that reached a KMS call, including
 *  a run that then failed, so no signature goes unrecorded. */
export function renderRunTranscript(t: RunTranscript): string {
  const lines = [
    "# status-list signing run",
    `# mode:        ${t.mode}`,
    ...(t.mode === "local" ? ["# DRY RUN — ephemeral key, no KMS call; the artifact is NOT production"] : []),
    `# started:     ${t.startedAt}`,
    `# list:        ${t.list.statusListFile} (${t.list.fragment}, bit ${t.list.statusListBit})`,
    `# signed by:   did:web:credentials.andamio.io#${t.signingKey.fragment}`,
    ...(t.mode === "kms" ? [`# KMS key:     ${t.signingKey.kmsKeyVersionName}`] : []),
    ...(t.keyPin ? [`# key pin + verify: ${t.keyPin}`] : []),
    t.mode === "kms"
      ? `# KMS asymmetric-sign calls: ${t.kmsCalls}`
      : `# signer calls (ephemeral key, no KMS): ${t.kmsCalls}`,
    `# encodedList: ${t.encodedListSource}`,
    `# proof.created: ${t.created ?? "(none: run did not complete)"}`,
    `# outcome:     ${t.outcome}`,
    `# artifact sha256: ${t.artifactSha256 ?? "(not written)"}`,
    `proofValue:  ${t.proofValue ?? "(none)"}`,
    "",
  ];
  return lines.join("\n");
}

/** A re-sign reproduces an artifact only under the key that signed it: refuse
 *  when the artifact's (first) proof names another verification method. */
export function assertResignKey(artifact: any, key: KeyEntry): void {
  const proof = Array.isArray(artifact?.proof) ? artifact.proof[0] : artifact?.proof;
  const expected = verificationMethodId(key);
  if (proof?.verificationMethod !== expected) {
    throw new Error(
      `the artifact was signed by ${proof?.verificationMethod}, but KMS_KEY_VERSION_NAME is ${expected} — set it to that key's version to run resign-check`,
    );
  }
}

/** Places a signed status list so that the served file never exists without
 *  its run transcript. `produce` signs and returns the file body; `transcribe`
 *  records the run (the body on success, `undefined` on failure) or returns
 *  `undefined` when there is nothing to record. The body is staged next to
 *  `outFile` and renamed into place only after the transcript is written; on
 *  any failure the staged file is removed and `outFile` is left as it was. */
export async function placeSignedList(
  outFile: string,
  produce: () => Promise<string>,
  transcribe: (body: string | undefined) => Promise<void> | undefined,
): Promise<string> {
  const tmp = `${outFile}.tmp-${process.pid}`;
  let body: string;
  try {
    body = await produce();
    await fs.writeFile(tmp, body);
  } catch (e) {
    // The run already failed: record it, and report a transcript or cleanup
    // failure without replacing the signing error that is propagating.
    await Promise.resolve().then(() => transcribe(undefined)).catch((te) =>
      console.error(`TRANSCRIPT NOT WRITTEN: ${(te as Error).message}`));
    await fs.rm(tmp, { force: true }).catch((re) =>
      console.error(`staged file not removed (${tmp}): ${(re as Error).message}`));
    throw e;
  }
  // A run that signed must be transcribed before its artifact is placed.
  await Promise.resolve().then(() => transcribe(body)).catch(async (e) => {
    await fs.rm(tmp, { force: true });
    throw e;
  });
  await fs.rename(tmp, outFile).catch(async (e) => {
    await fs.rm(tmp, { force: true });
    throw new Error(`artifact not placed at ${outFile} (its transcript says OK; discard that transcript): ${(e as Error).message}`);
  });
  return body;
}
