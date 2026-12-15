// Hermetic checks for the status-list signing run: argument parsing, the output
// path guard, the published-key check, transcript naming, encodedList byte
// reuse, the KMS key pin, and placing the artifact only after its transcript. Node builtins only (status-list-run.ts is dependency-free), so the
// signing-hardening CI job runs it with no npm install. No KMS, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  assertKeyPublished,
  parseSignStatusListArgs,
  placeSignedList,
  refuseStatusOutPath,
  assertResignKey,
  renderRunTranscript,
  resolveKeyPin,
  transcriptFileName,
} from "./status-list-run.ts";
import { buildStatusListCredential, encodeStatusList, reusableEncodedList } from "./status-list.ts";
import { assertSignable, loadKeyRegistry, parseKeyRegistry } from "../keys/registry.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = loadKeyRegistry();
const ISSUER_DID = "did:web:credentials.andamio.io";

test("parse: --list and --signer are required; no default target list", () => {
  assert.throws(() => parseSignStatusListArgs([]), /--list/);
  assert.throws(() => parseSignStatusListArgs(["--signer", "kms"]), /--list/);
  assert.throws(() => parseSignStatusListArgs(["--list", "key-2026-12"]), /--signer/);
  assert.throws(() => parseSignStatusListArgs(["--list", "key-2026-12", "--signer", "hsm"]), /--signer/);
});

test("parse: a kms run takes no --out (it writes the list its registry entry names)", () => {
  assert.deepEqual(parseSignStatusListArgs(["--list", "key-2026-12", "--signer", "kms"]), {
    list: "key-2026-12",
    signer: "kms",
    out: undefined,
  });
  assert.throws(
    () => parseSignStatusListArgs(["--list", "key-2026-12", "--signer", "kms", "--out", "/tmp/x.json"]),
    /--out is for --signer local/,
  );
});

test("parse: a local dry run requires --out; repeated single-value flags are refused", () => {
  assert.throws(() => parseSignStatusListArgs(["--list", "key-2026-12", "--signer", "local"]), /--out/);
  assert.deepEqual(
    parseSignStatusListArgs(["--list", "key-2026-12", "--signer", "local", "--out", "scratch/list.json"]).out,
    "scratch/list.json",
  );
  assert.throws(
    () => parseSignStatusListArgs(["--list", "key-2026-12", "--list", "key-2026-07", "--signer", "kms"]),
    /given more than once/,
  );
});

test("out guard: a dry-run output may not land under status/ (the served tree)", () => {
  assert.throws(() => refuseStatusOutPath(join(REPO, "status", "key-epoch-2026-12.json"), REPO, REPO), /status\//);
  assert.throws(() => refuseStatusOutPath("status/x.json", REPO, REPO), /status\//);
  const ok = refuseStatusOutPath("out/status-list-dry.json", REPO, REPO);
  assert.equal(ok, join(REPO, "out", "status-list-dry.json"));
  // npm runs sign:status from signing/: the served tree is still <repo>/status/.
  const signingDir = join(REPO, "signing");
  assert.throws(() => refuseStatusOutPath("../status/key-epoch-2026-07.json", signingDir, REPO), /status\//);
  assert.equal(refuseStatusOutPath("status/x.json", signingDir, REPO), join(signingDir, "status", "x.json"));
  assert.throws(() => refuseStatusOutPath("status", REPO, REPO), /status\//);
});

test("published-key check: the signing key must be in the committed did.json with the same multibase", () => {
  const did = {
    verificationMethod: REGISTRY.map((k) => ({
      id: `${ISSUER_DID}#${k.fragment}`,
      type: "Multikey",
      controller: ISSUER_DID,
      publicKeyMultibase: k.publicKeyMultibase,
    })),
  };
  for (const k of REGISTRY) assert.doesNotThrow(() => assertKeyPublished(k, did));

  const unpublished = { ...REGISTRY[1], fragment: "key-2027-01" };
  assert.throws(() => assertKeyPublished(unpublished, did), /not published in the committed did\.json/);

  const rotated = { ...REGISTRY[0], publicKeyMultibase: REGISTRY[1].publicKeyMultibase };
  assert.throws(() => assertKeyPublished(rotated, did), /publicKeyMultibase/);
});

test("transcript names: one file per run, attributable to the list and the signing key, never overwriting another", () => {
  const a = transcriptFileName("kms", "key-2026-12", "key-2026-12", "2026-12-08T10:00:00.000Z");
  const b = transcriptFileName("kms", "key-2026-12", "key-2026-12", "2026-12-08T10:00:01.000Z");
  assert.notEqual(a, b);
  assert.match(a, /^status-list-kms-list-key-2026-12-signed-key-2026-12-2026-12-08T10-00-00-000Z\.txt$/);
  assert.notEqual(
    transcriptFileName("kms", "key-2026-07", "key-2026-12", "2026-12-08T10:00:00.000Z"),
    transcriptFileName("kms", "key-2026-12", "key-2026-12", "2026-12-08T10:00:00.000Z"),
    "the covered list is part of the name",
  );
});

test("transcript text records the list, the signing key, the KMS call count and the proof", () => {
  const text = renderRunTranscript({
    mode: "kms",
    list: REGISTRY[1],
    signingKey: REGISTRY[1],
    startedAt: "2026-12-08T10:00:00.000Z",
    kmsCalls: 1,
    outcome: "OK",
    artifactSha256: "ab".repeat(32),
    proofValue: "zXYZ",
    created: "2026-12-01T00:00:00Z",
    encodedListSource: "built",
  });
  assert.match(text, /mode:\s+kms/);
  assert.match(text, /list:\s+status\/key-epoch-2026-12\.json \(key-2026-12, bit 0\)/);
  assert.match(text, /signed by:\s+did:web:credentials\.andamio\.io#key-2026-12/);
  assert.match(text, /KMS asymmetric-sign calls:\s+1/);
  assert.match(text, /outcome:\s+OK/);
  assert.match(text, /proofValue:\s+zXYZ/);
});

test("encodedList reuse: a committed list whose bits match the declared state keeps its exact bytes", () => {
  const built: any = buildStatusListCredential(ISSUER_DID, REGISTRY[0]);
  // Same bits, different gzip bytes: the OS byte (header offset 9) patched to
  // macOS's value, as in the committed file. gunzip ignores it, so the bits match.
  const raw = Buffer.from(built.credentialSubject.encodedList.slice(1), "base64url");
  raw[9] = 0x13;
  const foreign = "u" + raw.toString("base64url");
  assert.notEqual(foreign, built.credentialSubject.encodedList);
  const committedSameBits = { credentialSubject: { encodedList: foreign } };
  assert.equal(reusableEncodedList(committedSameBits, built.credentialSubject.encodedList), foreign);
  // Bits differ (a kill-switch flip): the freshly built encoding wins.
  const flipped = new Uint8Array(16384);
  flipped[0] = 0b1000_0000;
  const committedFlipped = { credentialSubject: { encodedList: encodeStatusList(flipped) } };
  assert.equal(
    reusableEncodedList(committedFlipped, built.credentialSubject.encodedList),
    built.credentialSubject.encodedList,
  );
  // No committed file yet (a new list): build fresh.
  assert.equal(reusableEncodedList(undefined, built.credentialSubject.encodedList), built.credentialSubject.encodedList);
});


// --- resolveKeyPin: the KMS key pin for a status-list run -------------------

{
  const key = { fragment: "key-x", publicKeyMultibase: "z6MkA" } as any;
  const vmId = "did:web:credentials.andamio.io#key-x";
  const doc = (mb?: string) => ({ verificationMethod: mb ? [{ id: vmId, publicKeyMultibase: mb }] : [] });

  test("resolveKeyPin: key live and matching → live did.json", () => {
    assert.equal(resolveKeyPin({ key, vmId, kmsMultibase: "z6MkA", committedDid: doc("z6MkA"), liveDid: doc("z6MkA") }), "live did.json");
  });
  test("resolveKeyPin: key not live yet → committed did.json", () => {
    assert.equal(
      resolveKeyPin({ key, vmId, kmsMultibase: "z6MkA", committedDid: doc("z6MkA"), liveDid: doc() }),
      "committed did.json (not yet deployed)",
    );
  });
  test("resolveKeyPin: KMS key differs from the registry → refused", () => {
    assert.throws(() => resolveKeyPin({ key, vmId, kmsMultibase: "z6MkB", committedDid: doc("z6MkB"), liveDid: doc() }), /registry/);
  });
  test("resolveKeyPin: committed did.json differs or lacks the key → refused", () => {
    assert.throws(() => resolveKeyPin({ key, vmId, kmsMultibase: "z6MkA", committedDid: doc("z6MkB"), liveDid: doc() }), /committed did.json/);
    assert.throws(() => resolveKeyPin({ key, vmId, kmsMultibase: "z6MkA", committedDid: doc(), liveDid: doc() }), /committed did.json/);
  });
  test("resolveKeyPin: live did.json publishes a different key under the id → refused", () => {
    assert.throws(() => resolveKeyPin({ key, vmId, kmsMultibase: "z6MkA", committedDid: doc("z6MkA"), liveDid: doc("z6MkB") }), /live did.json/);
  });
}

test("resign key check: the configured key must be the one that signed the artifact", () => {
  const [k07, k12] = ["key-2026-07", "key-2026-12"].map((f) => loadKeyRegistry().find((k) => k.fragment === f)!);
  const signedBy = (vm: string) => ({ proof: { verificationMethod: vm } });
  assertResignKey(signedBy(`did:web:credentials.andamio.io#key-2026-07`), k07);
  assert.throws(() => assertResignKey(signedBy(`did:web:credentials.andamio.io#key-2026-07`), k12), /#key-2026-07.*#key-2026-12/);
  assertResignKey({ proof: [{ verificationMethod: `did:web:credentials.andamio.io#key-2026-12` }] }, k12);
  assert.throws(() => assertResignKey({}, k12), /undefined/);
});

test("placeSignedList: places the list only after its transcript is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "place-"));
  const out = join(dir, "list.json");
  const seen: (string | undefined)[] = [];
  await placeSignedList(out, async () => "signed\n", async (body) => {
    seen.push(body);
    assert.deepEqual(readdirSync(dir).filter((f) => f === "list.json"), [], "placed before transcript");
  });
  assert.deepEqual(seen, ["signed\n"]);
  assert.equal(readFileSync(out, "utf8"), "signed\n");
  assert.deepEqual(readdirSync(dir), ["list.json"]);
});

test("placeSignedList: a failed transcript leaves the old list and no staged file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "place-"));
  const out = join(dir, "list.json");
  writeFileSync(out, "old\n");
  await assert.rejects(
    placeSignedList(out, async () => "new\n", () => Promise.reject(new Error("EEXIST transcript"))),
    /EEXIST transcript/,
  );
  assert.equal(readFileSync(out, "utf8"), "old\n");
  assert.deepEqual(readdirSync(dir), ["list.json"]);
});

test("placeSignedList: a failed signing transcribes FAILED and keeps the signing error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "place-"));
  const out = join(dir, "list.json");
  const seen: (string | undefined)[] = [];
  await assert.rejects(
    placeSignedList(out, () => Promise.reject(new Error("kms down")), async (body) => {
      seen.push(body);
      throw new Error("transcript also failed");
    }),
    /kms down/,
  );
  assert.deepEqual(seen, [undefined]);
  assert.deepEqual(readdirSync(dir), []);
});

test("placeSignedList: a failed rename removes the staged file and says the transcript is void", async () => {
  const dir = mkdtempSync(join(tmpdir(), "place-"));
  const out = join(dir, "list.json");
  mkdirSync(out);
  writeFileSync(join(out, "blocker"), "");
  await assert.rejects(
    placeSignedList(out, async () => "new\n", async () => {}),
    /artifact not placed .*discard that transcript/,
  );
  assert.deepEqual(readdirSync(dir), ["list.json"]);
});

test("placeSignedList: a run with nothing to transcribe still places the list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "place-"));
  const out = join(dir, "list.json");
  assert.equal(await placeSignedList(out, async () => "signed\n", () => undefined), "signed\n");
  assert.equal(readFileSync(out, "utf8"), "signed\n");
  assert.deepEqual(readdirSync(dir), ["list.json"]);
  await assert.rejects(placeSignedList(join(dir, "b.json"), () => Promise.reject(new Error("kms down")), () => undefined), /kms down/);
  assert.deepEqual(readdirSync(dir), ["list.json"]);
});

test("placeSignedList: a transcriber that throws synchronously still removes the staged file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "place-"));
  const out = join(dir, "list.json");
  await assert.rejects(placeSignedList(out, async () => "new\n", () => { throw new Error("sync"); }), /sync/);
  assert.deepEqual(readdirSync(dir), []);
});


test("re-signing a withdrawn key's list: the signing key must be published, and the covered (withdrawn) key need not be", () => {
  const [first, second] = parseKeyRegistry({
    keys: [
      { ...REGISTRY[0], revoked: "2026-12-14T09:30:00Z" },
      REGISTRY[1],
    ],
  });
  // The did.json after withdrawal: the withdrawn key's verificationMethod is gone.
  const didAfterWithdrawal = {
    verificationMethod: [{
      id: `${ISSUER_DID}#${second.fragment}`,
      type: "Multikey",
      controller: ISSUER_DID,
      publicKeyMultibase: second.publicKeyMultibase,
    }],
  };
  assert.doesNotThrow(() => assertKeyPublished(second, didAfterWithdrawal), "another published key signs the withdrawn list");
  assert.throws(() => assertKeyPublished(first, didAfterWithdrawal), /not published in the committed did\.json/, "the withdrawn key is not published");
  assert.throws(() => assertSignable(first), /withdrawn.*must not sign/, "the withdrawn key cannot sign, published or not");
});
