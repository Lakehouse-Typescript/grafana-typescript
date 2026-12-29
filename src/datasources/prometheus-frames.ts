import type { DataFrame, DataFrameField } from "./query.js";

/** @internal Only report diagnostics from validated responses to a panel. */
export class PrometheusResponseError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function labels(value: unknown): Record<string, string> {
  if (!record(value) || Object.values(value).some((item) => typeof item !== "string")) {
    throw new PrometheusResponseError("Invalid Prometheus labels");
  }
  return value as Record<string, string>;
}

function timestamp(value: unknown): number {
  if (typeof value === "number") {
    const ms = Math.round(value * 1_000);
    if (Number.isSafeInteger(ms)) return ms;
  }
  throw new PrometheusResponseError("Invalid Prometheus timestamp");
}

function sample(value: unknown): number | null {
  if (value === "NaN" || value === "+Inf" || value === "-Inf") return null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new PrometheusResponseError("Invalid Prometheus sample");
}

function timeField(interval?: number): DataFrameField {
  return {
    name: "Time", type: "time", typeInfo: { frame: "time.Time" },
    ...(interval === undefined ? {} : { config: { interval } }),
  };
}

function valueField(metric: Record<string, string>): DataFrameField {
  return { name: "Value", type: "number", typeInfo: { frame: "float64", nullable: true }, labels: metric };
}

export function metricFrames(data: unknown, refId: string, interval?: number): DataFrame[] {
  if (!record(data)) throw new PrometheusResponseError("Invalid Prometheus result");
  const { result, resultType } = data;
  if (!Array.isArray(result) || (resultType !== "matrix" && resultType !== "vector" && resultType !== "scalar")) {
    throw new PrometheusResponseError("Expected numeric Prometheus series or a scalar");
  }
  const series = resultType === "scalar" ? [{ metric: {}, value: result }] : result;
  return series.map((item: unknown) => {
    if (!record(item) || item.histograms !== undefined || item.histogram !== undefined) {
      throw new PrometheusResponseError("Use a numeric PromQL expression for histogram results");
    }
    const points = resultType === "matrix" ? item.values : [item.value];
    if (!Array.isArray(points)) throw new PrometheusResponseError("Invalid Prometheus samples");
    const times: number[] = [];
    const values: Array<number | null> = [];
    for (const pair of points) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new PrometheusResponseError("Invalid Prometheus sample pair");
      times.push(timestamp(pair[0]));
      values.push(sample(pair[1]));
    }
    return {
      schema: {
        refId,
        meta: { custom: { resultType } },
        fields: [timeField(interval), valueField(labels(item.metric))],
      },
      data: { values: [times, values] },
    };
  });
}

export function exemplarFrames(data: unknown, refId: string, traceUrl?: string): DataFrame[] {
  if (!Array.isArray(data)) throw new PrometheusResponseError("Invalid Prometheus exemplar result");
  const frames: DataFrame[] = [];
  // Bound expansion of sparse label sets into a rectangular frame.
  let remainingCells = 1_000_000;
  for (const group of data) {
    if (!record(group) || !Array.isArray(group.exemplars)) throw new PrometheusResponseError("Invalid Prometheus exemplar series");
    const times: number[] = [];
    const values: Array<number | null> = [];
    const columns = new Map<string, Array<string | null>>();
    for (const item of group.exemplars) {
      if (!record(item)) throw new PrometheusResponseError("Invalid Prometheus exemplar");
      for (const [key, value] of Object.entries(labels(item.labels))) {
        let column = columns.get(key);
        if (!column) {
          remainingCells -= group.exemplars.length;
          if (remainingCells < 0) throw new PrometheusResponseError("Too many Prometheus exemplar labels");
          column = new Array<string | null>(group.exemplars.length).fill(null);
          columns.set(key, column);
        }
        column[times.length] = value;
      }
      times.push(timestamp(item.timestamp));
      values.push(sample(item.value));
    }
    if (!times.length) continue;
    const fields = [timeField(), valueField(labels(group.seriesLabels))];
    for (const name of columns.keys()) {
      fields.push({
        name, type: "string", typeInfo: { frame: "string", nullable: true },
        ...(name === "trace_id" && traceUrl ? { config: { links: [{ title: "View trace", url: traceUrl }] } } : {}),
      });
    }
    frames.push({
      schema: { refId, fields, meta: { dataTopic: "annotations", custom: { resultType: "exemplar" } } },
      data: { values: [times, values, ...columns.values()] },
    });
  }
  return frames;
}
