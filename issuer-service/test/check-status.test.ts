// Post-sign status check: the entry must point at the signing key's own list
// and registry bit.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { makeCheckStatus } from "../src/issue.ts";
import { loadKeyRegistry, statusListUrl } from "../../keys/registry.ts";

const KEY = loadKeyRegistry()[0];
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATUS_LIST = JSON.parse(readFileSync(path.join(HERE, "..", "..", KEY.statusListFile), "utf8"));

function entry(index: number) {
  return {
    type: "BitstringStatusListEntry",
    statusPurpose: STATUS_LIST.credentialSubject.statusPurpose,
    statusListCredential: statusListUrl(KEY),
    statusListIndex: String(index),
  };
}

test("the signing key's registry bit verifies", async () => {
  const check = makeCheckStatus(STATUS_LIST, statusListUrl(KEY), KEY.statusListBit);
  assert.deepEqual(await check({ credential: { credentialStatus: entry(KEY.statusListBit) } }), { verified: true });
});

test("any other statusListIndex is refused, even when that bit is clear", async () => {
  const check = makeCheckStatus(STATUS_LIST, statusListUrl(KEY), KEY.statusListBit);
  const result: any = await check({ credential: { credentialStatus: entry(KEY.statusListBit + 1) } });
  assert.equal(result.verified, false);
  assert.match(String(result.error), /registry bit/);
});

test("an entry pointing at another key's list is refused, even with the right bit", async () => {
  const other = loadKeyRegistry().find((k) => k.fragment !== KEY.fragment)!;
  const check = makeCheckStatus(STATUS_LIST, statusListUrl(KEY), KEY.statusListBit);
  const credentialStatus = { ...entry(KEY.statusListBit), statusListCredential: statusListUrl(other) };
  const result: any = await check({ credential: { credentialStatus } });
  assert.equal(result.verified, false);
  assert.match(String(result.error), /points at/);
});
