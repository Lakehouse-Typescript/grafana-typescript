import type { DataSourceRecord } from "./store.js";

export interface DataSourceQuery {
  refId: string;
  queryType: string;
  maxDataPoints: number;
  intervalMs: number;
  from: number;
  to: number;
  model: Record<string, unknown>;
  dataSourceType?: string;
}

export interface DataFrameField {
  name: string;
  type: string;
  typeInfo?: {
    frame: string;
    nullable?: boolean;
  };
  labels?: Record<string, string>;
  config?: Record<string, unknown>;
}

export interface DataFrame {
  schema: {
    refId: string;
    fields: DataFrameField[];
    meta?: {
      type?: string;
      dataTopic?: string;
      custom?: Record<string, unknown>;
    };
  };
  data: {
    values: unknown[][];
    entities?: Array<{ Inf?: number[]; NegInf?: number[]; NaN?: number[] } | null>;
  };
}

export interface DataSourceQueryExecutionContext {
  dataSource: DataSourceRecord;
  query: DataSourceQuery;
  secureJsonData: Record<string, string>;
  signal?: AbortSignal;
}

export interface DataSourceQueryExecutionResult {
  frames: DataFrame[];
  error?: string;
  errorSource?: string;
  status?: number;
}

export interface DataSourceQueryExecutor {
  execute(context: DataSourceQueryExecutionContext): Promise<DataSourceQueryExecutionResult> | DataSourceQueryExecutionResult;
}

export class DataSourceQueryRegistry {
  private readonly executors = new Map<string, DataSourceQueryExecutor>();

  register(dataSourceType: string, executor: DataSourceQueryExecutor): this {
    const type = dataSourceType.trim();
    if (!type) {
      throw new TypeError("A data-source type is required");
    }
    if (this.executors.has(type)) {
      throw new Error(`A query executor is already registered for data-source type ${type}`);
    }
    this.executors.set(type, executor);
    return this;
  }

  get(dataSourceType: string): DataSourceQueryExecutor | undefined {
    return this.executors.get(dataSourceType.trim());
  }
}

const DEFAULT_CSV_VALUES = "1,20,90,30,5,0";
const RANDOM_WALK_POINT_LIMIT = 10_000;

function modelNumber(model: Record<string, unknown>, name: string, fallback: number): number {
  const value = model[name];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function modelText(model: Record<string, unknown>, name: string, fallback: string): string {
  const value = model[name];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string`);
  }
  return value;
}

function csvValues(input: string): { values: unknown[]; type: string; frame: string; nullable: boolean } {
  const parts = input.split(",").map((part) => part.trim());
  const isNull = (part: string) => part === "" || part.toLowerCase() === "null";

  const first = parts[0]?.toLowerCase();
  if (first === "true" || first === "false" || first === "t" || first === "f") {
    if (!parts.every((part) => isNull(part) || ["true", "false", "t", "f"].includes(part.toLowerCase()))) {
      throw new TypeError("CSV Metric Values must use one consistent value type");
    }
    return {
      values: parts.map((part) => isNull(part) ? null : ["true", "t"].includes(part.toLowerCase())),
      type: "boolean",
      frame: "bool",
      nullable: true,
    };
  }

  const nonNullParts = parts.filter((part) => !isNull(part));
  const integerValues = nonNullParts.map((part) => Number(part));
  if (integerValues.length > 0 && nonNullParts.every((part) => /^[+-]?\d+$/.test(part)) && integerValues.every(Number.isSafeInteger)) {
    const values = parts.map((part) => isNull(part) ? null : Number(part));
    return {
      values,
      type: "number",
      frame: "int64",
      nullable: true,
    };
  }
  const numericValues = nonNullParts.map((part) => Number(part));
  if (numericValues.length > 0 && numericValues.every(Number.isFinite)) {
    return {
      values: parts.map((part) => isNull(part) ? null : Number(part)),
      type: "number",
      frame: "float64",
      nullable: true,
    };
  }

  return {
    values: parts.map((part) => isNull(part) ? null : part),
    type: "string",
    frame: "string",
    nullable: true,
  };
}

function labelsFromText(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const labels: Record<string, string> = {};
  for (const part of value.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const labelValue = part.slice(separator + 1).trim();
    if (name) {
      labels[name] = labelValue;
    }
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
}

function deterministicRandom(seedText: string): () => number {
  let seed = 2_166_136_261;
  for (let index = 0; index < seedText.length; index += 1) {
    seed = Math.imul(seed ^ seedText.charCodeAt(index), 16_777_619) >>> 0;
  }
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function timeField(intervalMs: number): DataFrameField {
  return {
    name: "time",
    type: "time",
    typeInfo: { frame: "time.Time" },
    config: { interval: intervalMs },
  };
}

class TestDataQueryExecutor implements DataSourceQueryExecutor {
  execute({ query }: DataSourceQueryExecutionContext): DataSourceQueryExecutionResult {
    const scenario = modelText(query.model, "scenarioId", query.queryType || "random_walk");
    switch (scenario) {
      case "csv_metric_values":
        return this.csvMetricValues(query);
      case "random_walk":
        return this.randomWalk(query);
      case "random_walk_table":
        return this.randomWalkTable(query);
      default:
        return {
          frames: [],
          error: `TestData scenario ${scenario} is not available`,
          errorSource: "plugin",
          status: 400,
        };
    }
  }

  private csvMetricValues(query: DataSourceQuery): DataSourceQueryExecutionResult {
    const stringInput = modelText(query.model, "stringInput", DEFAULT_CSV_VALUES);
    if (!stringInput.trim()) {
      return {
        frames: [{ schema: { refId: query.refId, fields: [] }, data: { values: [] } }],
      };
    }
    const parsed = csvValues(stringInput);
    const timeValues = parsed.values.map((_value, index) => {
      const step = parsed.values.length > 1 ? Math.floor((query.to - query.from) / (parsed.values.length - 1)) : 0;
      return query.from + index * step;
    });
    const alias = modelText(query.model, "alias", "").trim();
    const labels = labelsFromText(query.model.labels);
    return {
      frames: [{
        schema: {
          refId: query.refId,
          fields: [
            timeField(query.intervalMs),
            {
              name: alias || `${query.refId}-series`,
              type: parsed.type,
              typeInfo: { frame: parsed.frame, nullable: parsed.nullable },
              ...(labels ? { labels } : {}),
            },
          ],
        },
        data: { values: [timeValues, parsed.values] },
      }],
    };
  }

  private randomWalk(query: DataSourceQuery): DataSourceQueryExecutionResult {
    const seriesCount = modelNumber(query.model, "seriesCount", 1);
    const startValue = modelNumber(query.model, "startValue", 50);
    const spread = modelNumber(query.model, "spread", 1);
    const noise = modelNumber(query.model, "noise", 0);
    const dropPercent = modelNumber(query.model, "dropPercent", 0);
    const minimum = query.model.min === undefined ? undefined : modelNumber(query.model, "min", 0);
    const maximum = query.model.max === undefined ? undefined : modelNumber(query.model, "max", 0);
    if (!Number.isInteger(seriesCount) || seriesCount < 1 || seriesCount > 100) {
      throw new TypeError("seriesCount must be an integer from 1 to 100");
    }
    if (spread < 0 || noise < 0 || dropPercent < 0 || dropPercent > 100) {
      throw new TypeError("spread and noise must be non-negative, and dropPercent must be from 0 to 100");
    }
    if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
      throw new TypeError("min must be less than or equal to max");
    }

    const pointCount = Math.min(
      RANDOM_WALK_POINT_LIMIT,
      Math.max(0, Math.ceil((query.to - query.from) / query.intervalMs)),
    );
    const frames: DataFrame[] = [];
    const alias = modelText(query.model, "alias", "").trim();
    const labels = labelsFromText(query.model.labels);
    for (let seriesIndex = 0; seriesIndex < seriesCount; seriesIndex += 1) {
      const random = deterministicRandom(`${query.from + query.to + seriesIndex}`);
      let walker = startValue;
      const timeValues: number[] = [];
      const valueValues: Array<number | null> = [];
      for (let index = 0; index < pointCount; index += 1) {
        let value = walker + random() * noise;
        if (minimum !== undefined && value < minimum) {
          value = minimum;
          walker = minimum;
        }
        if (maximum !== undefined && value > maximum) {
          value = maximum;
          walker = maximum;
        }
        if (random() * 100 >= dropPercent) {
          timeValues.push(query.from + index * query.intervalMs);
          valueValues.push(value);
        }
        walker += (random() - 0.5) * spread;
      }
      frames.push({
        schema: {
          refId: query.refId,
          fields: [
            timeField(query.intervalMs),
            {
              name: alias || `${query.refId}-series${seriesIndex === 0 ? "" : seriesIndex}`,
              type: "number",
              typeInfo: { frame: "float64", nullable: true },
              ...(labels ? { labels } : {}),
            },
          ],
        },
        data: { values: [timeValues, valueValues] },
      });
    }
    return { frames };
  }

  private randomWalkTable(query: DataSourceQuery): DataSourceQueryExecutionResult {
    const startValue = modelNumber(query.model, "startValue", 50);
    const withNil = query.model.withNil ?? false;
    if (typeof withNil !== "boolean") {
      throw new TypeError("withNil must be a boolean");
    }
    const pointCount = Math.min(
      query.maxDataPoints,
      RANDOM_WALK_POINT_LIMIT,
      Math.max(0, Math.ceil((query.to - query.from) / query.intervalMs)),
    );
    const random = deterministicRandom(`${query.from + query.to}`);
    let walker = startValue;
    const times: number[] = [];
    const values: Array<number | null> = [];
    const minimums: Array<number | null> = [];
    const maximums: Array<number | null> = [];
    const information: string[] = [];
    const states: number[] = [];
    for (let index = 0; index < pointCount; index += 1) {
      let state = 0;
      const delta = random() - 0.5;
      walker += delta;
      let info = delta > 0 ? "up" : "down";
      state = delta > 0 ? 1 : 2;
      if (Math.abs(delta) > 0.4) {
        info += " fast";
      }
      let value: number | null = walker;
      let minimum: number | null = walker - random() * 2.5 - 0.01;
      let maximum: number | null = walker + random() * 2.5 + 0.01;
      if (withNil && random() > 0.8) {
        if (random() > 0.2) value = null;
        if (random() > 0.2) minimum = null;
        if (random() > 0.2) maximum = null;
        state = 0;
      }
      times.push(query.from + index * query.intervalMs);
      values.push(value);
      minimums.push(minimum);
      maximums.push(maximum);
      information.push(info);
      states.push(state);
    }
    return {
      frames: [{
        schema: {
          refId: query.refId,
          fields: [
            { name: "Time", type: "time", typeInfo: { frame: "time.Time" } },
            { name: "Value", type: "number", typeInfo: { frame: "float64", nullable: true } },
            { name: "Min", type: "number", typeInfo: { frame: "float64", nullable: true } },
            { name: "Max", type: "number", typeInfo: { frame: "float64", nullable: true } },
            { name: "Info", type: "string", typeInfo: { frame: "string" } },
            {
              name: "State",
              type: "enum",
              typeInfo: { frame: "enum" },
              config: { typeConfig: { enum: { text: ["Unknown", "Up", "Down"] } } },
            },
          ],
        },
        data: { values: [times, values, minimums, maximums, information, states] },
      }],
    };
  }
}

export function createDefaultDataSourceQueryRegistry(): DataSourceQueryRegistry {
  const executor = new TestDataQueryExecutor();
  return new DataSourceQueryRegistry()
    .register("testdata", executor)
    .register("grafana-testdata-datasource", executor);
}
