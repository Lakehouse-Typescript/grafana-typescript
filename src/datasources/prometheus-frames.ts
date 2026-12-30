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

function histogramFrame(
  points: unknown[], metric: Record<string, string>, refId: string, resultType: string, interval?: number,
): DataFrame {
  const times: number[] = [];
  const lower: Array<number | null> = [];
  const upper: Array<number | null> = [];
  const counts: Array<number | null> = [];
  const layouts: number[] = [];
  const entities: NonNullable<DataFrame["data"]["entities"]> = [null, null, null, null, null];

  // Grafana's JSON format restores non-finite numbers by column and row.
  // This keeps unbounded cells distinct from gaps after JSON serialization.
  function numberAt(value: unknown, column: number): number | null {
    const parsed = sample(value);
    if (parsed !== null) { return parsed; }
    let key: "Inf" | "NegInf" | "NaN" = "NaN";
    if (value === "+Inf") { key = "Inf"; }
    if (value === "-Inf") { key = "NegInf"; }
    if (key === "NaN" && column !== 3) { throw new PrometheusResponseError("Invalid Prometheus histogram bound"); }
    const lookup = entities[column] ??= {};
    (lookup[key] ??= []).push(times.length);
    return null;
  }

  for (const pair of points) {
    if (!Array.isArray(pair) || pair.length !== 2 || !record(pair[1])) {
      throw new PrometheusResponseError("Invalid Prometheus histogram sample");
    }
    const time = timestamp(pair[0]);
    const { count, sum, buckets = [] } = pair[1];
    sample(count);
    sample(sum);
    if (!Array.isArray(buckets)) { throw new PrometheusResponseError("Invalid Prometheus histogram buckets"); }
    for (const bucket of buckets) {
      if (!Array.isArray(bucket) || bucket.length !== 4 || !Number.isInteger(bucket[0]) || bucket[0] < 0 || bucket[0] > 3) {
        throw new PrometheusResponseError("Invalid Prometheus histogram bucket");
      }
      const min = numberAt(bucket[1], 1);
      const max = numberAt(bucket[2], 2);
      if (bucket[1] === "+Inf" || bucket[2] === "-Inf" || (min !== null && max !== null && min > max)) {
        throw new PrometheusResponseError("Invalid Prometheus histogram bounds");
      }
      lower.push(min);
      upper.push(max);
      counts.push(numberAt(bucket[3], 3));
      layouts.push(bucket[0]);
      times.push(time);
    }
  }
  return {
    schema: {
      refId,
      meta: { type: "heatmap-cells", custom: { resultType } },
      fields: [
        { ...timeField(interval), name: "xMax", labels: metric },
        ...["yMin", "yMax", "count", "yLayout"].map((name) => ({
          name, type: "number", typeInfo: { frame: name === "yLayout" ? "int8" : "float64" }, labels: metric,
        })),
      ],
    },
    data: {
      values: [times, lower, upper, counts, layouts],
      ...(entities.some(Boolean) ? { entities } : {}),
    },
  };
}

function seriesPoints(item: Record<string, unknown>, matrix: boolean): { points: unknown[]; histograms: unknown[] } {
  if (matrix) {
    const { values = [], histograms = [] } = item;
    if (item.value !== undefined || item.histogram !== undefined || !Array.isArray(values) || !Array.isArray(histograms)) {
      throw new PrometheusResponseError("Invalid Prometheus matrix samples");
    }
    if (item.values === undefined && !histograms.length) {
      throw new PrometheusResponseError("Expected Prometheus values or histogram samples");
    }
    return { points: values, histograms };
  }
  if (item.values !== undefined || item.histograms !== undefined || (item.value !== undefined && item.histogram !== undefined)) {
    throw new PrometheusResponseError("Invalid Prometheus vector sample");
  }
  if (item.histogram !== undefined) { return { points: [], histograms: [item.histogram] }; }
  return { points: [item.value], histograms: [] };
}

export function metricFrames(data: unknown, refId: string, interval?: number): DataFrame[] {
  if (!record(data)) throw new PrometheusResponseError("Invalid Prometheus result");
  const { result, resultType } = data;
  if (!Array.isArray(result) || (resultType !== "matrix" && resultType !== "vector" && resultType !== "scalar")) {
    throw new PrometheusResponseError("Expected Prometheus series or a scalar");
  }
  const series = resultType === "scalar" ? [{ metric: {}, value: result }] : result;
  const frames: DataFrame[] = [];
  for (const item of series) {
    if (!record(item)) { throw new PrometheusResponseError("Invalid Prometheus series"); }
    const metric = labels(item.metric);
    const { points, histograms } = seriesPoints(item, resultType === "matrix");
    if (histograms.length) {
      frames.push(histogramFrame(histograms, metric, refId, resultType, interval));
      // A range can span a switch between float and histogram samples.
      if (!points.length) { continue; }
    }
    const times: number[] = [];
    const values: Array<number | null> = [];
    for (const pair of points) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new PrometheusResponseError("Invalid Prometheus sample pair");
      times.push(timestamp(pair[0]));
      values.push(sample(pair[1]));
    }
    frames.push({
      schema: {
        refId,
        meta: { custom: { resultType } },
        fields: [timeField(interval), valueField(metric)],
      },
      data: { values: [times, values] },
    });
  }
  return frames;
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
