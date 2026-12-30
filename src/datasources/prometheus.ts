import type { DataFrame, DataSourceQuery, DataSourceQueryExecutionResult, DataSourceQueryExecutor } from "./query.js";
import { exemplarFrames, metricFrames, PrometheusResponseError, record } from "./prometheus-frames.js";

/** A trusted server-side binding. The stored proxy data source must match all three properties. */
export interface PrometheusSource {
  organizationId: number;
  uid: string;
  /** Prometheus base URL, including any path prefix such as /v1/prometheus. */
  url: string;
  /** Optional Grafana data link with a ${__value.raw} placeholder for the trace_id field. */
  traceUrl?: string;
  /** Optional database for a GreptimeDB endpoint. */
  database?: string;
}

export interface PrometheusQueryOptions {
  sources: readonly PrometheusSource[];
  /** Deadline for a panel query, including reading all responses. Defaults to 30 seconds. */
  timeoutMs?: number;
  /** Maximum decoded JSON size per upstream response. Defaults to 8 MiB. */
  maxResponseBytes?: number;
}

type Endpoint = "query" | "query_range" | "query_exemplars";

function baseUrl(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password ||
    url.href.includes("?") || url.href.includes("#")) {
    throw new TypeError("Expected a Prometheus HTTP(S) base URL without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

function bindSources(sources: readonly PrometheusSource[]): Map<string, PrometheusSource> {
  const bindings = new Map<string, PrometheusSource>();
  if (!sources.length) throw new TypeError("Configure at least one Prometheus source");
  for (const { organizationId, uid, url, traceUrl, database } of sources) {
    if (!Number.isSafeInteger(organizationId) || organizationId < 1 || typeof uid !== "string" || !uid.trim()) {
      throw new TypeError("Bind Prometheus to a positive organization ID and a data-source UID");
    }
    const key = `${organizationId}:${uid}`;
    if (bindings.has(key)) throw new TypeError("Duplicate Prometheus data-source binding");
    if (traceUrl !== undefined) {
      const link = new URL(traceUrl);
      if (!traceUrl.includes("${__value.raw}") || !["http:", "https:"].includes(link.protocol) || link.username || link.password) {
        throw new TypeError("Provide an HTTP(S) trace URL containing ${__value.raw}");
      }
    }
    if (database !== undefined && (typeof database !== "string" || !database.trim())) {
      throw new TypeError("Provide a database name");
    }
    bindings.set(key, { organizationId, uid, url: baseUrl(url), ...(traceUrl && { traceUrl }), ...(database && { database }) });
  }
  return bindings;
}

function endpoints({ model, queryType }: DataSourceQuery): Endpoint[] {
  for (const key of ["instant", "range", "exemplar"]) {
    if (model[key] !== undefined && typeof model[key] !== "boolean") throw new TypeError(`${key} must be a boolean`);
  }
  const paths: Endpoint[] = [];
  // Alert rules carry the query type outside the panel model. An explicit
  // view takes precedence over that default, including range-only panels.
  const instant = model.instant ?? (queryType === "instant" && !model.range);
  if (model.range ?? !instant) paths.push("query_range");
  if (instant) paths.push("query");
  if (model.exemplar) paths.push("query_exemplars");
  if (!paths.length) throw new TypeError("Select a range, instant or exemplar query");
  return paths;
}

async function responseData(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new PrometheusResponseError("Empty Prometheus response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new PrometheusResponseError("Prometheus response exceeded maxResponseBytes");
    chunks.push(chunk);
  }
  const envelope: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  if (!record(envelope) || envelope.status !== "success") throw new PrometheusResponseError("Unsuccessful Prometheus response");
  return envelope.data;
}

function failure(error: string, status: number, errorSource = "plugin"): DataSourceQueryExecutionResult {
  return { frames: [], error, errorSource, status };
}

/** Register under "prometheus" in a DataSourceQueryRegistry to enable only the configured endpoints. */
export function createPrometheusQueryExecutor({
  sources, timeoutMs = 30_000, maxResponseBytes = 8 * 1024 * 1024,
}: PrometheusQueryOptions): DataSourceQueryExecutor {
  const bindings = bindSources(sources);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new TypeError("Invalid timeoutMs");
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) throw new TypeError("Invalid maxResponseBytes");

  return {
    async execute({ dataSource, query, signal }) {
      const source = bindings.get(`${dataSource.organizationId}:${dataSource.uid}`);
      const unbound = () => failure("Prometheus data source does not match a configured endpoint", 403);
      if (!source || dataSource.type !== "prometheus" || dataSource.access !== "proxy") return unbound();
      try {
        if (baseUrl(dataSource.url) !== source.url) return unbound();
      } catch {
        return unbound();
      }

      const { expr } = query.model;
      if (typeof expr !== "string" || !expr.trim()) return failure("Provide a PromQL expression in expr", 400);
      let paths: Endpoint[];
      try {
        paths = endpoints(query);
      } catch (error) {
        return failure((error as Error).message, 400);
      }
      const { from, to, intervalMs, maxDataPoints, refId } = query;
      // Prometheus includes both bounds. A single-point request needs a step longer than the range.
      const span = to - from;
      const step = Math.max(intervalMs, maxDataPoints === 1 ? span + 1 : Math.ceil(span / (maxDataPoints - 1)));
      const stop = new AbortController();
      const timeout = AbortSignal.timeout(timeoutMs);
      const cancel = AbortSignal.any([timeout, stop.signal, ...(signal ? [signal] : [])]);

      const request = async (path: Endpoint): Promise<DataFrame[]> => {
        const url = new URL(`${source.url}/api/v1/${path}`);
        url.searchParams.set("query", expr);
        if (source.database) url.searchParams.set("db", source.database);
        if (path === "query") url.searchParams.set("time", String(to / 1_000));
        else {
          url.searchParams.set("start", String(from / 1_000));
          url.searchParams.set("end", String(to / 1_000));
          if (path === "query_range") url.searchParams.set("step", `${step}ms`);
        }
        // Fixed GET paths follow the proxy's read-only policy. Panel fields never supply transport settings.
        const response = await fetch(url, { redirect: "manual", signal: cancel });
        if (!response.ok) {
          await response.body?.cancel();
          throw new PrometheusResponseError(`Prometheus ${path} returned HTTP ${response.status}`, response.status >= 400 ? response.status : 502);
        }
        const data = await responseData(response, maxResponseBytes);
        return path === "query_exemplars"
          ? exemplarFrames(data, refId, source.traceUrl)
          : metricFrames(data, refId, path === "query_range" ? step : undefined);
      };

      try {
        return { frames: (await Promise.all(paths.map(request))).flat() };
      } catch (error) {
        signal?.throwIfAborted();
        if (timeout.aborted) return failure("Prometheus query timed out", 504, "downstream");
        if (error instanceof PrometheusResponseError) return failure(error.message, error.status, "downstream");
        return failure("Prometheus request failed or returned invalid data", 502, "downstream");
      } finally {
        stop.abort();
      }
    },
  };
}
