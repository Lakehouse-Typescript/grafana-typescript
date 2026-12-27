import type { LokiAlertHistoryConfig } from "../config.js";
import { ResourceStoreError } from "./resource-store.js";

const defaultQueryRangeMs = 6 * 60 * 60 * 1_000;
const queryTimeoutMs = 10_000;
const stateNames = new Map(["Normal", "Alerting", "Pending", "NoData", "Error", "Recovering"]
  .map((state) => [state.toLowerCase(), state] as const));
const floatSignMask = 1n << 63n;
const floatFractionMask = (1n << 52n) - 1n;
const floatSignificandMask = 1n << 52n;
const fixedPointScale = 1_000_000n;

export interface LokiAlertHistoryQuery {
  alertId?: number;
  alertUID?: string;
  dashboardUID?: string;
  panelId?: number;
  from?: number;
  to?: number;
  limit: number;
  tags?: string[];
  type?: string;
}

interface LokiEntry {
  previous: string;
  current: string;
  values: Record<string, unknown>;
  dashboardUID: string;
  panelID: number;
  ruleTitle: string;
  ruleID: number;
  ruleUID: string;
  labels: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function failedHistoryQuery(): ResourceStoreError {
  return new ResourceStoreError(500, "InternalError", "Failed to get alert history");
}

function lokiEndpoint(config: LokiAlertHistoryConfig): URL {
  const remoteUrl = config.remoteReadUrl ?? config.remoteUrl;
  if (!remoteUrl) {
    throw failedHistoryQuery();
  }
  const endpoint = new URL(remoteUrl);
  const basePath = endpoint.pathname.replace(/\/+$/, "");
  if (basePath.endsWith("/loki/api/v1/query_range")) {
    endpoint.pathname = basePath;
  } else if (basePath.endsWith("/loki")) {
    endpoint.pathname = `${basePath}/api/v1/query_range`;
  } else {
    endpoint.pathname = `${basePath}/loki/api/v1/query_range`;
  }
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint;
}

function quoteLogQL(value: string): string {
  return JSON.stringify(value);
}

function buildLogQL(organizationId: number, query: LokiAlertHistoryQuery): string {
  let logQL = `{orgID=${quoteLogQL(String(organizationId))},from=${quoteLogQL("state-history")}}`;
  const filters = [query.alertUID, query.dashboardUID].filter((value): value is string => Boolean(value));
  const hasRuleId = query.alertId !== undefined && query.alertId !== 0;
  for (const value of filters) {
    const encodedValue = JSON.stringify(value).slice(1, -1);
    logQL += ` |= ${quoteLogQL(encodedValue)}`;
  }
  if (filters.length > 0 || hasRuleId || (query.panelId !== undefined && query.panelId !== 0)) {
    logQL += " | json";
  }
  if (query.alertUID) {
    logQL += ` | ruleUID=${quoteLogQL(query.alertUID)}`;
  }
  if (query.dashboardUID) {
    logQL += ` | dashboardUID=${quoteLogQL(query.dashboardUID)}`;
  }
  if (hasRuleId) {
    logQL += ` | ruleID=${quoteLogQL(String(query.alertId))}`;
  }
  if (query.panelId !== undefined && query.panelId !== 0) {
    logQL += ` | panelID=${query.panelId}`;
  }
  return logQL;
}

function queryBounds(query: LokiAlertHistoryQuery, now: number): { from: number; to: number } {
  const to = query.to !== undefined && query.to !== 0 ? query.to : now;
  const from = query.from !== undefined && query.from !== 0 ? query.from : now - defaultQueryRangeMs;
  return { from, to };
}

function parseState(value: string): { state: string; reason: string } | null {
  const separator = value.indexOf(" ");
  const token = separator < 0 ? value : value.slice(0, separator);
  const state = stateNames.get(token.toLowerCase());
  if (!state) {
    return null;
  }
  const reason = separator < 0 ? "" : value.slice(separator + 1).replace(/^[()]+|[()]+$/g, "");
  return { state, reason };
}

// Match Grafana's fixed-point formatting, including ties-to-even and large values.
function formatFixedSix(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const negative = (bits & floatSignMask) !== 0n;
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & floatFractionMask;
  const significand = exponent === 0 ? fraction : floatSignificandMask | fraction;
  const binaryExponent = exponent === 0 ? -1074 : exponent - 1023 - 52;
  let scaled = significand * fixedPointScale;
  if (binaryExponent >= 0) {
    scaled <<= BigInt(binaryExponent);
  } else {
    const denominator = 1n << BigInt(-binaryExponent);
    const quotient = scaled / denominator;
    const remainder = scaled % denominator;
    const doubledRemainder = remainder * 2n;
    scaled = doubledRemainder > denominator || (doubledRemainder === denominator && quotient % 2n === 1n)
      ? quotient + 1n
      : quotient;
  }
  const whole = scaled / fixedPointScale;
  const fractionText = String(scaled % fixedPointScale).padStart(6, "0");
  return `${negative ? "-" : ""}${whole}.${fractionText}`;
}

function shouldRecordAnnotation(entry: LokiEntry): boolean {
  const current = parseState(entry.current);
  const previous = parseState(entry.previous);
  if (!current || !previous) {
    return false;
  }
  if (current.state === previous.state && current.reason === previous.reason) {
    return false;
  }
  if (current.state === "Normal" && previous.state === "Normal" && current.reason === "MissingSeries") {
    return false;
  }
  if (current.state === "Normal" && current.reason === "" && previous.state === "Normal" &&
      (previous.reason === "Paused" || previous.reason === "Updated")) {
    return false;
  }
  if (current.reason.includes("KeepLast") && !previous.reason.includes("KeepLast")) {
    return false;
  }
  return !(current.state === "Normal" && previous.state === "Normal" && (
    (current.reason === "" && previous.reason === "NoData") ||
    (current.reason === "NoData" && previous.reason === "")
  ));
}

function parseEntry(value: unknown): LokiEntry | null {
  const entry = asRecord(value);
  if (!entry ||
      typeof entry.previous !== "string" ||
      typeof entry.current !== "string" ||
      typeof entry.dashboardUID !== "string" ||
      typeof entry.ruleTitle !== "string" ||
      typeof entry.ruleUID !== "string") {
    return null;
  }
  const panelID = entry.panelID === undefined ? 0 : entry.panelID;
  const ruleID = entry.ruleID === undefined ? 0 : entry.ruleID;
  if (!Number.isSafeInteger(panelID) || (panelID as number) < 0 ||
      !Number.isSafeInteger(ruleID) || (ruleID as number) < 0) {
    return null;
  }
  const values = asRecord(entry.values);
  const labels = entry.labels === undefined || entry.labels === null ? {} : asRecord(entry.labels);
  if (!values || !labels || Object.values(values).some((item) => typeof item !== "number" || !Number.isFinite(item)) ||
      Object.values(labels).some((item) => typeof item !== "string")) {
    return null;
  }
  return {
    previous: entry.previous,
    current: entry.current,
    values,
    dashboardUID: entry.dashboardUID,
    panelID: panelID as number,
    ruleTitle: entry.ruleTitle,
    ruleID: ruleID as number,
    ruleUID: entry.ruleUID,
    labels,
  };
}

function annotationText(entry: LokiEntry): { text: string; data: Record<string, unknown> } {
  const labels = Object.entries(entry.labels as Record<string, string>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
  const state = parseState(entry.current)?.state;
  if (state === "Error") {
    return { text: `${entry.ruleTitle} {${labels}} - Error`, data: { error: null } };
  }
  if (state === "NoData") {
    return { text: `${entry.ruleTitle} {${labels}} - No data`, data: { noData: true } };
  }
  const sortedValues = Object.fromEntries(Object.entries(entry.values).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  const valuesText = Object.entries(sortedValues)
    .map(([key, value]) => `${key}=${formatFixedSix(value as number)}`)
    .join(", ");
  return { text: `${entry.ruleTitle} {${labels}} - ${valuesText}`, data: { values: sortedValues } };
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) {
    return null;
  }
  try {
    const timestampNanos = BigInt(value);
    let timestampMs = timestampNanos / 1_000_000n;
    if (timestampNanos < 0n && timestampNanos % 1_000_000n !== 0n) {
      timestampMs -= 1n;
    }
    const timestamp = Number(timestampMs);
    return Number.isSafeInteger(timestamp) ? timestamp : null;
  } catch {
    return null;
  }
}

function annotationsFromResponse(body: unknown, query: LokiAlertHistoryQuery): Record<string, unknown>[] {
  const response = asRecord(body);
  const data = asRecord(response?.data);
  if (response?.status !== "success" || !Array.isArray(data?.result)) {
    throw failedHistoryQuery();
  }
  const annotations: Record<string, unknown>[] = [];
  for (const result of data.result) {
    const stream = asRecord(result);
    if (!Array.isArray(stream?.values)) {
      continue;
    }
    for (const sample of stream.values) {
      if (!Array.isArray(sample) || sample.length < 2 || typeof sample[1] !== "string") {
        continue;
      }
      const time = parseTimestampMs(sample[0]);
      if (time === null) {
        continue;
      }
      let rawEntry: unknown;
      try {
        rawEntry = JSON.parse(sample[1]) as unknown;
      } catch {
        continue;
      }
      const entry = parseEntry(rawEntry);
      if (!entry || !shouldRecordAnnotation(entry)) {
        continue;
      }
      if (query.alertId !== undefined && query.alertId !== 0 && entry.ruleID !== query.alertId) {
        continue;
      }
      const annotation = annotationText(entry);
      annotations.push({
        ...(entry.ruleID > 0 ? { alertId: entry.ruleID } : {}),
        ...(entry.ruleUID ? { alertUID: entry.ruleUID } : {}),
        dashboardUID: entry.dashboardUID,
        ...(entry.panelID > 0 ? { panelId: entry.panelID } : {}),
        newState: entry.current,
        prevState: entry.previous,
        time,
        text: annotation.text,
        data: annotation.data,
      });
    }
  }
  return annotations;
}

export async function queryLokiAlertHistory(
  config: LokiAlertHistoryConfig,
  organizationId: number,
  query: LokiAlertHistoryQuery,
): Promise<Record<string, unknown>[]> {
  if (query.type === "annotation" || (query.tags?.length && !query.dashboardUID)) {
    return [];
  }
  const logQL = buildLogQL(organizationId, query);
  if (Buffer.byteLength(logQL, "utf8") > config.maxQuerySize) {
    throw new ResourceStoreError(400, "BadRequest", "The alert history query exceeds the configured maximum size");
  }
  const { from, to } = queryBounds(query, Date.now());
  if (from > to) {
    return [];
  }
  const endpoint = lokiEndpoint(config);
  endpoint.searchParams.set("query", logQL);
  endpoint.searchParams.set("start", (BigInt(from) * 1_000_000n).toString());
  endpoint.searchParams.set("end", (BigInt(to) * 1_000_000n).toString());
  endpoint.searchParams.set("limit", String(query.limit > 0 ? query.limit : 100));
  endpoint.searchParams.set("direction", "backward");

  const headers = new Headers();
  if (config.tenantId) {
    headers.set("X-Scope-OrgID", config.tenantId);
  }
  if (config.basicAuthUsername && config.basicAuthPassword) {
    headers.set("Authorization", `Basic ${Buffer.from(`${config.basicAuthUsername}:${config.basicAuthPassword}`).toString("base64")}`);
  }

  let response: Response;
  try {
    response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(queryTimeoutMs) });
  } catch {
    throw failedHistoryQuery();
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw failedHistoryQuery();
  }
  let body: unknown;
  try {
    body = await response.json() as unknown;
  } catch {
    throw failedHistoryQuery();
  }
  return annotationsFromResponse(body, query);
}
