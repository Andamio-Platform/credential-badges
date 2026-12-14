// Structured service logging. Every line is one JSON object with a `severity`
// (Cloud Logging's level field). A line written inside a request also carries
// `logging.googleapis.com/trace`, taken from the request's trace headers, so it
// joins the platform request log. The trace field needs the project id, which
// is read once at boot from the metadata server; when that is unavailable
// (local runs, tests) the field is simply omitted.

export type Severity = "DEBUG" | "INFO" | "WARNING" | "ERROR" | "CRITICAL";

export interface LogOpts {
  /** Full trace resource name, `projects/<project>/traces/<trace-id>`. */
  trace?: string;
  /** Extra structured context; never overrides `severity` or `message`. */
  fields?: Record<string, unknown>;
}

/** Call shape for injected loggers (server and drift-check take one). */
export type LogFn = (severity: Severity, message: string, opts?: LogOpts) => void;

export const TRACE_FIELD = "logging.googleapis.com/trace";
export const PROJECT_ID_METADATA_URL =
  "http://metadata.google.internal/computeMetadata/v1/project/project-id";

let projectId: string | null = null;
let sink: ((line: string) => void) | null = null;

export function getLogProjectId(): string | null {
  return projectId;
}

export function setLogProjectId(id: string | null): void {
  projectId = id;
}

/** Test seam: capture lines instead of writing them to stderr. */
export function setLogSink(next: ((line: string) => void) | null): void {
  sink = next;
}

/** Pure: one JSON object, no trailing newline. */
export function formatLogLine(severity: Severity, message: string, opts: LogOpts = {}): string {
  const line: Record<string, unknown> = { ...(opts.fields ?? {}), severity, message };
  if (opts.trace !== undefined) line[TRACE_FIELD] = opts.trace;
  return JSON.stringify(line);
}

export const emit: LogFn = (severity, message, opts) => {
  const line = formatLogLine(severity, message, opts);
  if (sink) sink(line);
  else process.stderr.write(line + "\n");
};

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;
const CLOUD_TRACE_RE = /^([0-9a-f]{32})(?:\/\d+)?(?:;o=[01])?$/;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;

function validTraceId(id: string): boolean {
  return id !== "0".repeat(32);
}

/** W3C `traceparent`: `00-<32 hex trace>-<16 hex span>-<2 hex flags>`. Returns the trace id. */
export function parseTraceparent(value: string | undefined): string | null {
  const m = value?.match(TRACEPARENT_RE);
  return m && validTraceId(m[1]) ? m[1] : null;
}

/** `X-Cloud-Trace-Context`: `<32 hex trace>[/<decimal span>][;o=<0|1>]`. Returns the trace id. */
export function parseCloudTraceContext(value: string | undefined): string | null {
  const m = value?.match(CLOUD_TRACE_RE);
  return m && validTraceId(m[1]) ? m[1] : null;
}

type Headers = Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The trace field for a request, or undefined when no trace header parses or
 * the project id is unknown. `traceparent` wins over `X-Cloud-Trace-Context`.
 */
export function traceFromHeaders(
  headers: Headers,
  project: string | null = getLogProjectId(),
): string | undefined {
  if (!project) return undefined;
  const traceId =
    parseTraceparent(header(headers, "traceparent")) ??
    parseCloudTraceContext(header(headers, "x-cloud-trace-context"));
  return traceId ? `projects/${project}/traces/${traceId}` : undefined;
}

/**
 * Reads the project id from the metadata server. Fail-soft: any error, non-200,
 * timeout or implausible value yields null, and the caller carries on without
 * trace fields.
 */
export async function loadProjectIdFromMetadata(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1000,
): Promise<string | null> {
  try {
    const res = await fetchImpl(PROJECT_ID_METADATA_URL, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const id = (await res.text()).trim();
    return PROJECT_ID_RE.test(id) ? id : null;
  } catch {
    return null;
  }
}
