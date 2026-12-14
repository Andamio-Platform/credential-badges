// Structured logging: one JSON object per line, `severity` always present, the
// trace field only when a trace header parses AND the project id is known.
// Hermetic: the sink and the metadata fetch are injected.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  emit,
  formatLogLine,
  getLogProjectId,
  loadProjectIdFromMetadata,
  parseCloudTraceContext,
  parseTraceparent,
  setLogProjectId,
  setLogSink,
  traceFromHeaders,
} from "../src/log.ts";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";
const TP = `00-${TRACE}-${SPAN}-01`;
const XCTC = `${TRACE}/12345;o=1`;

test("traceparent becomes projects/<project>/traces/<trace-id>", () => {
  assert.equal(
    traceFromHeaders({ traceparent: TP }, "my-proj"),
    `projects/my-proj/traces/${TRACE}`,
  );
});

test("X-Cloud-Trace-Context is used when traceparent is absent", () => {
  assert.equal(
    traceFromHeaders({ "x-cloud-trace-context": XCTC }, "my-proj"),
    `projects/my-proj/traces/${TRACE}`,
  );
  // The span and the sampling flag are optional in the legacy header.
  assert.equal(
    traceFromHeaders({ "x-cloud-trace-context": TRACE }, "my-proj"),
    `projects/my-proj/traces/${TRACE}`,
  );
});

test("traceparent wins when both headers are present", () => {
  const other = "1".repeat(32);
  assert.equal(
    traceFromHeaders({ traceparent: TP, "x-cloud-trace-context": `${other}/1;o=1` }, "p"),
    `projects/p/traces/${TRACE}`,
  );
});

test("a malformed traceparent falls back to X-Cloud-Trace-Context, else nothing", () => {
  const bad = [
    `00-${TRACE.toUpperCase()}-${SPAN}-01`, // uppercase hex
    `00-${TRACE.slice(1)}-${SPAN}-01`, // short trace id
    `00-${TRACE}-${SPAN.slice(1)}-01`, // short span id
    `00-${TRACE}-${SPAN}`, // missing flags
    `ff-${TRACE}-${SPAN}-01`, // invalid version
    `00-${"0".repeat(32)}-${SPAN}-01`, // all-zero trace id is invalid
    "garbage",
    "",
  ];
  for (const v of bad) {
    assert.equal(traceFromHeaders({ traceparent: v }, "p"), undefined, `accepted ${v}`);
    assert.equal(
      traceFromHeaders({ traceparent: v, "x-cloud-trace-context": XCTC }, "p"),
      `projects/p/traces/${TRACE}`,
      `no fallback for ${v}`,
    );
  }
});

test("a malformed X-Cloud-Trace-Context yields no trace", () => {
  for (const v of ["xyz", `${TRACE}/abc;o=1`, `${TRACE}/1;o=2`, `${TRACE.toUpperCase()}/1`]) {
    assert.equal(parseCloudTraceContext(v), null, `accepted ${v}`);
    assert.equal(traceFromHeaders({ "x-cloud-trace-context": v }, "p"), undefined);
  }
});

test("absent headers yield no trace", () => {
  assert.equal(traceFromHeaders({}, "p"), undefined);
  assert.equal(parseTraceparent(undefined), null);
});

test("trace is omitted when the project id is unknown", () => {
  assert.equal(traceFromHeaders({ traceparent: TP }, null), undefined);
  const line = JSON.parse(formatLogLine("ERROR", "boom", { trace: undefined }));
  assert.equal("logging.googleapis.com/trace" in line, false);
  assert.deepEqual(Object.keys(line).sort(), ["message", "severity"]);
});

test("formatLogLine writes one JSON object with severity, message and the trace field", () => {
  const line = formatLogLine("WARNING", "cache read failed", {
    trace: `projects/p/traces/${TRACE}`,
    fields: { cache_key: "k1" },
  });
  assert.equal(line.includes("\n"), false);
  assert.deepEqual(JSON.parse(line), {
    severity: "WARNING",
    message: "cache read failed",
    "logging.googleapis.com/trace": `projects/p/traces/${TRACE}`,
    cache_key: "k1",
  });
});

test("fields cannot overwrite severity or message", () => {
  const parsed = JSON.parse(formatLogLine("INFO", "real", { fields: { severity: "ERROR", message: "x" } }));
  assert.equal(parsed.severity, "INFO");
  assert.equal(parsed.message, "real");
});

test("a multi-line exception stays on one physical line and round-trips intact", () => {
  const stack = "Error: boom\n    at handler (server.ts:10:5)\n    at next (x.ts:1:1)";
  const line = formatLogLine("ERROR", `unexpected error: ${stack}`);
  assert.equal(line.includes("\n"), false);
  assert.equal(JSON.parse(line).message, `unexpected error: ${stack}`);
});

test("emit sends each severity through the sink", () => {
  const lines: string[] = [];
  setLogSink((l) => lines.push(l));
  try {
    for (const s of ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] as const) {
      emit(s, `level ${s}`);
    }
  } finally {
    setLogSink(null);
  }
  assert.deepEqual(
    lines.map((l) => JSON.parse(l).severity),
    ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"],
  );
});

test("metadata project id: sends the Metadata-Flavor header and returns the id", async () => {
  let seen: { url: string; headers: any } | null = null;
  const fetchImpl = (async (url: any, init: any) => {
    seen = { url: String(url), headers: init?.headers };
    return new Response("my-proj\n", { status: 200 });
  }) as typeof fetch;
  assert.equal(await loadProjectIdFromMetadata(fetchImpl, 1000), "my-proj");
  assert.equal(
    seen!.url,
    "http://metadata.google.internal/computeMetadata/v1/project/project-id",
  );
  assert.equal(seen!.headers["Metadata-Flavor"], "Google");
});

test("metadata project id is fail-soft: unreachable, non-200, timeout and junk all give null", async () => {
  const unreachable = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  assert.equal(await loadProjectIdFromMetadata(unreachable, 1000), null);

  const notFound = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  assert.equal(await loadProjectIdFromMetadata(notFound, 1000), null);

  const junk = (async () => new Response("<html>not a project</html>", { status: 200 })) as unknown as typeof fetch;
  assert.equal(await loadProjectIdFromMetadata(junk, 1000), null);

  // A server that never answers must be cut off by the timeout, not wait forever.
  const hangs = ((_: any, init: any) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })) as unknown as typeof fetch;
  const started = Date.now();
  assert.equal(await loadProjectIdFromMetadata(hangs, 50), null);
  assert.ok(Date.now() - started < 1000);
});

test("the process-wide project id starts unset and can be injected", () => {
  assert.equal(getLogProjectId(), null);
  setLogProjectId("injected-proj");
  try {
    assert.equal(traceFromHeaders({ traceparent: TP }), `projects/injected-proj/traces/${TRACE}`);
  } finally {
    setLogProjectId(null);
  }
});
