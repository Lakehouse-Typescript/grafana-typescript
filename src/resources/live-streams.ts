import type { DataFrameField } from "../datasources/query.js";
import type { LiveChannelHandler, LivePushContext, LivePushProvider } from "./live.js";

interface InfluxField {
  name: string;
  value: number | bigint | boolean | string | null;
  type: "int64" | "float64" | "boolean" | "string";
}

interface InfluxMetric {
  measurement: string;
  tags: Record<string, string>;
  fields: InfluxField[];
  timestampNanoseconds: bigint;
  timestampMilliseconds: number;
}

interface LiveTelemetryFrame {
  schema: {
    name: string;
    fields: DataFrameField[];
  };
  data: {
    values: unknown[][];
  };
}

interface CachedManagedChannel {
  frame: LiveTelemetryFrame;
  schema: string;
  rateBuckets: Map<number, number>;
}

export interface LiveManagedChannel {
  channel: string;
  minute_rate: number;
  data: { schema: LiveTelemetryFrame["schema"] };
}

export type LiveStreamPublisher = (namespace: string, channel: string, data: unknown) => void;

const streamTokenPattern = /^[A-Za-z0-9_-]+$/;
const streamPathPattern = /^[A-Za-z0-9_./=-]+$/;

function unescapeLineProtocol(value: string, allowed: ReadonlySet<string>): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";
    if (character === "\\" && index + 1 < value.length) {
      const next = value[index + 1] ?? "";
      if (allowed.has(next)) {
        result += next;
        index += 1;
        continue;
      }
    }
    result += character;
  }
  return result;
}

function splitUnescaped(value: string, delimiter: string, quotes = false): string[] {
  const parts: string[] = [];
  let start = 0;
  let escaped = false;
  let inQuotes = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quotes && character === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && character === delimiter) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function firstUnescaped(value: string, delimiter: string, quotes = false): number {
  let escaped = false;
  let inQuotes = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quotes && character === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && character === delimiter) {
      return index;
    }
  }
  return -1;
}

function compareStrings(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function parseStringField(source: string): string {
  if (source.length < 2 || !source.startsWith('"') || !source.endsWith('"')) {
    throw new TypeError("Invalid Influx string field");
  }
  const end = source.length - 1;
  let value = "";
  for (let index = 1; index < end; index += 1) {
    const character = source[index] ?? "";
    if (character === '"') {
      throw new TypeError("Invalid Influx string field");
    }
    if (character === "\\") {
      const next = source[index + 1];
      if (next === undefined || index + 1 >= end) {
        throw new TypeError("Invalid Influx string field");
      }
      if (next === "\\" || next === '"') {
        value += next;
        index += 1;
      } else {
        value += character;
      }
      continue;
    }
    value += character;
  }
  return value;
}

function parseFieldValue(source: string): Pick<InfluxField, "type" | "value"> {
  if (source.startsWith('"')) {
    return {
      type: "string",
      value: parseStringField(source),
    };
  }

  const lowered = source.toLowerCase();
  if (["t", "true"].includes(lowered)) {
    return { type: "boolean", value: true };
  }
  if (["f", "false"].includes(lowered)) {
    return { type: "boolean", value: false };
  }

  if (source === "NaN" || source === "+Inf" || source === "Inf" || source === "-Inf") {
    return { type: "float64", value: null };
  }
  if (source.endsWith("i") || source.endsWith("u")) {
    const integer = source.slice(0, -1);
    if (integer.length > 20 || !/^[+-]?\d+$/.test(integer) || (source.endsWith("u") && integer.startsWith("-"))) {
      throw new TypeError("Invalid Influx integer field");
    }
    const parsed = BigInt(integer);
    if (parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n) {
      throw new TypeError("Influx integer field is outside the supported int64 range");
    }
    return { type: "int64", value: parsed };
  }
  if (!source || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(source)) {
    throw new TypeError("Invalid Influx field value");
  }
  const value = Number(source);
  return { type: "float64", value: Number.isFinite(value) ? value : null };
}

function parseInfluxLine(line: string): InfluxMetric {
  const firstSpace = firstUnescaped(line, " ");
  if (firstSpace <= 0) {
    throw new TypeError("Influx metric is missing its field set");
  }
  const measurementAndTags = line.slice(0, firstSpace);
  const fieldAndTimestamp = line.slice(firstSpace).trimStart();
  const secondSpace = firstUnescaped(fieldAndTimestamp, " ", true);
  const fieldSet = secondSpace < 0 ? fieldAndTimestamp : fieldAndTimestamp.slice(0, secondSpace);
  const timestampSource = secondSpace < 0 ? undefined : fieldAndTimestamp.slice(secondSpace).trim();
  if (!fieldSet) {
    throw new TypeError("Influx metric has an empty field set");
  }

  const headParts = splitUnescaped(measurementAndTags, ",");
  const rawMeasurement = headParts.shift() ?? "";
  const measurement = unescapeLineProtocol(rawMeasurement, new Set(["\\", ",", " "]));
  if (!measurement) {
    throw new TypeError("Influx metric has an empty measurement");
  }

  const tags: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const rawTag of headParts) {
    const separator = firstUnescaped(rawTag, "=");
    if (separator <= 0 || separator === rawTag.length - 1) {
      throw new TypeError("Invalid Influx tag");
    }
    const key = unescapeLineProtocol(rawTag.slice(0, separator), new Set(["\\", ",", " ", "="]));
    const value = unescapeLineProtocol(rawTag.slice(separator + 1), new Set(["\\", ",", " ", "="]));
    if (!key) {
      throw new TypeError("Influx tag key is empty");
    }
    tags[key] = value;
  }

  const fields: InfluxField[] = [];
  for (const rawField of splitUnescaped(fieldSet, ",", true)) {
    const separator = firstUnescaped(rawField, "=", true);
    if (separator <= 0 || separator === rawField.length - 1) {
      throw new TypeError("Invalid Influx field");
    }
    const name = unescapeLineProtocol(rawField.slice(0, separator), new Set(["\\", ",", " ", "="]));
    if (!name) {
      throw new TypeError("Influx field name is empty");
    }
    const parsed = parseFieldValue(rawField.slice(separator + 1));
    if (parsed.type === "string" && parsed.value === "NaN") {
      fields.push({ name, type: "float64", value: null });
    } else {
      fields.push({ name, ...parsed });
    }
  }
  if (fields.length === 0) {
    throw new TypeError("Influx metric has no fields");
  }

  let timestampNanoseconds: bigint;
  try {
    if (timestampSource !== undefined && (timestampSource.length > 20 || !/^[+-]?\d+$/.test(timestampSource))) {
      throw new TypeError("Invalid Influx timestamp");
    }
    timestampNanoseconds = timestampSource === undefined
      ? BigInt(Date.now()) * 1_000_000n
      : BigInt(timestampSource);
  } catch {
    throw new TypeError("Invalid Influx timestamp");
  }
  if (timestampNanoseconds < -(1n << 63n) || timestampNanoseconds > (1n << 63n) - 1n) {
    throw new TypeError("Influx timestamp is out of range");
  }
  const milliseconds = 1_000_000n;
  const timestampMilliseconds = Number(timestampNanoseconds >= 0n
    ? timestampNanoseconds / milliseconds
    : -((-timestampNanoseconds + milliseconds - 1n) / milliseconds));
  if (!Number.isFinite(timestampMilliseconds)) {
    throw new TypeError("Influx timestamp is out of range");
  }

  // A repeated field keeps its last value, because a frame has one cell for each field.
  const uniqueFields = [...new Map(fields.map((field) => [field.name, field])).values()];
  return { measurement, tags, fields: uniqueFields, timestampNanoseconds, timestampMilliseconds };
}

function parseInfluxMetrics(body: string): InfluxMetric[] {
  const metrics: InfluxMetric[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue;
    }
    metrics.push(parseInfluxLine(line));
  }
  return metrics;
}

function sortedTags(tags: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(tags).sort(([left], [right]) => compareStrings(left, right)));
}

function labelString(tags: Record<string, string>): string {
  return Object.entries(sortedTags(tags)).map(([key, value]) => `${key}=${value}`).join(", ");
}

function frameField(name: string, type: InfluxField["type"], tags?: Record<string, string>): DataFrameField {
  const fieldType = type === "int64" || type === "float64" ? "number" : type;
  const frameType = type === "boolean" ? "bool" : type;
  return {
    name,
    type: fieldType,
    typeInfo: { frame: frameType, nullable: true },
    ...(tags && Object.keys(tags).length > 0 ? { labels: sortedTags(tags) } : {}),
  };
}

const timeField: DataFrameField = {
  name: "time",
  type: "time",
  typeInfo: { frame: "time.Time" },
};

function labelsColumnFrames(metrics: InfluxMetric[]): LiveTelemetryFrame[] {
  const frames = new Map<string, LiveTelemetryFrame>();
  const fieldIndexes = new Map<string, Map<string, number>>();
  for (const metric of metrics) {
    let frame = frames.get(metric.measurement);
    if (!frame) {
      frame = {
        schema: {
          name: metric.measurement,
          fields: [
            { name: "labels", type: "string", typeInfo: { frame: "string" } },
            timeField,
          ],
        },
        data: { values: [[], []] },
      };
      frames.set(metric.measurement, frame);
      fieldIndexes.set(metric.measurement, new Map());
    }
    const values = frame.data.values;
    const rowIndex = values[0]?.length ?? 0;
    values[0]?.push(labelString(metric.tags));
    values[1]?.push(metric.timestampMilliseconds);
    const indexes = fieldIndexes.get(metric.measurement);
    if (!indexes) {
      throw new TypeError("Live stream field indexes are unavailable");
    }

    const metricFields = [...metric.fields].sort((left, right) => compareStrings(left.name, right.name));
    const present = new Set<string>();
    for (const field of metricFields) {
      let index = indexes.get(field.name);
      if (index === undefined) {
        index = frame.schema.fields.length;
        indexes.set(field.name, index);
        frame.schema.fields.push(frameField(field.name, field.type));
        values.push(Array.from({ length: rowIndex }, () => null));
      }
      const target = values[index];
      const definition = frame.schema.fields[index];
      if (!target || !definition) {
        throw new TypeError("Live stream field storage is inconsistent");
      }
      let value = field.value;
      const nextDefinition = frameField(field.name, field.type);
      if (
        (definition.type !== nextDefinition.type || definition.typeInfo?.frame !== nextDefinition.typeInfo?.frame) &&
        value !== null
      ) {
        value = definition.type === "string" ? String(value) : null;
      }
      target.push(value);
      present.add(field.name);
    }

    for (let index = 2; index < values.length; index += 1) {
      const name = frame.schema.fields[index]?.name;
      if (name && !present.has(name)) {
        values[index]?.push(null);
      }
    }
  }
  return [...frames.values()];
}

function wideFrames(metrics: InfluxMetric[]): LiveTelemetryFrame[] {
  const frames = new Map<string, LiveTelemetryFrame>();
  for (const metric of metrics) {
    const frameKey = JSON.stringify([metric.measurement, metric.timestampNanoseconds.toString()]);
    let frame = frames.get(frameKey);
    if (!frame) {
      frame = {
        schema: { name: metric.measurement, fields: [timeField] },
        data: { values: [[metric.timestampMilliseconds]] },
      };
      frames.set(frameKey, frame);
    }
    const metricFields = [...metric.fields].sort((left, right) => compareStrings(left.name, right.name));
    for (const field of metricFields) {
      frame.schema.fields.push(frameField(field.name, field.type, metric.tags));
      frame.data.values.push([field.value]);
    }
  }
  return [...frames.values()];
}

function cloneFrame(frame: LiveTelemetryFrame): LiveTelemetryFrame {
  return structuredClone(frame);
}

/** Drops the counts from more than a minute ago. The map is in time order, so this stops at the first recent one. */
function pruneRateBuckets(rateBuckets: Map<number, number>, now: number): void {
  for (const second of rateBuckets.keys()) {
    if (second > now - 60) {
      return;
    }
    rateBuckets.delete(second);
  }
}

export class InMemoryLivePushProvider implements LivePushProvider {
  private readonly channels = new Map<string, Map<string, CachedManagedChannel>>();
  readonly channelHandler: LiveChannelHandler;

  constructor(private readonly publish: LiveStreamPublisher) {
    this.channelHandler = {
      onSubscribe: (context) => {
        const frame = this.channels.get(context.namespace)?.get(context.channel)?.frame;
        return {
          status: "ok",
          ...(frame ? { data: cloneFrame(frame) } : {}),
        };
      },
      onPublish: () => ({ status: "permission-denied" }),
    };
  }

  list(namespace: string): readonly LiveManagedChannel[] {
    const channels = this.channels.get(namespace);
    if (!channels) {
      return [];
    }
    const now = Math.floor(Date.now() / 1000);
    return [...channels.entries()]
      .map(([channel, cached]) => {
        let minuteRate = 0;
        pruneRateBuckets(cached.rateBuckets, now);
        for (const count of cached.rateBuckets.values()) {
          minuteRate += count;
        }
        return {
          channel,
          minute_rate: minuteRate,
          data: { schema: structuredClone(cached.frame.schema) },
        };
      })
      .sort((left, right) => compareStrings(left.channel, right.channel));
  }

  push(context: LivePushContext): { status: "ok" | "invalid" | "not-found" | "failed" } {
    if (context.protocol === "pipeline-websocket") {
      return { status: "not-found" };
    }
    if (!streamTokenPattern.test(context.streamId)) {
      return { status: "invalid" };
    }
    const body = typeof context.body === "string"
      ? context.body
      : Buffer.isBuffer(context.body)
        ? context.body.toString("utf8")
        : null;
    if (body === null) {
      return { status: "invalid" };
    }
    const rawFormat = context.query.gf_live_frame_format;
    const format = (Array.isArray(rawFormat) ? rawFormat[0] : rawFormat)?.toLowerCase() || "labels_column";
    if (format !== "labels_column" && format !== "wide") {
      return { status: "invalid" };
    }

    let metrics: InfluxMetric[];
    let frames: LiveTelemetryFrame[];
    try {
      metrics = parseInfluxMetrics(body);
      frames = format === "wide" ? wideFrames(metrics) : labelsColumnFrames(metrics);
    } catch {
      return { status: "invalid" };
    }

    const publications: Array<{ channel: string; frame: LiveTelemetryFrame }> = [];
    for (const frame of frames) {
      const channel = `stream/${context.streamId}/${frame.schema.name}`;
      if (channel.length > 160 || !streamPathPattern.test(frame.schema.name) || frame.schema.name.startsWith("/") || frame.schema.name.endsWith("/")) {
        return { status: "invalid" };
      }
      publications.push({ channel, frame });
    }

    try {
      for (const { channel, frame } of publications) {
        const namespaceChannels = this.channels.get(context.namespace) ?? new Map<string, CachedManagedChannel>();
        this.channels.set(context.namespace, namespaceChannels);
        const current = namespaceChannels.get(channel);
        const schema = JSON.stringify(frame.schema);
        const schemaChanged = !current || current.schema !== schema;
        const rateBuckets = current?.rateBuckets ?? new Map<number, number>();
        const second = Math.floor(Date.now() / 1000);
        pruneRateBuckets(rateBuckets, second);
        rateBuckets.set(second, (rateBuckets.get(second) ?? 0) + 1);
        namespaceChannels.set(channel, { frame: cloneFrame(frame), schema, rateBuckets });
        this.publish(context.namespace, channel, schemaChanged ? frame : { data: frame.data });
      }
    } catch {
      return { status: "failed" };
    }
    return { status: "ok" };
  }
}
