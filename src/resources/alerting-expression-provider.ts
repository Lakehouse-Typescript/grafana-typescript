import type { DataFrame, DataFrameField, DataSourceQuery, DataSourceQueryRegistry } from "../datasources/query.js";
import type { DataSourceStore } from "../datasources/store.js";
import type { AlertInstanceEvaluation } from "./alerting-evaluator.js";
import type { AlertRuleEvaluationContext, AlertRuleEvaluationProvider, AlertRuleEvaluationResult } from "./alerting-evaluator-worker.js";
import { evaluateAlertingSql, type AlertSqlLimits } from "./alerting-sql.js";

interface EvaluationSeries {
  labels: Record<string, string>;
  values: Array<number | null>;
  times?: number[];
}

interface ExpressionEntry {
  refId: string;
  model: Record<string, unknown>;
  dataSourceUid?: string;
  queryType: string;
  isExpression: boolean;
  from?: string;
  to?: string;
  evaluationRange?: { from: number; to: number };
  source: boolean;
  math?: MathNode;
  dependencies: string[];
}

interface MathToken {
  kind: "number" | "reference" | "identifier" | "operator" | "punctuation";
  value: string;
}

type MathNode =
  | { kind: "number"; value: number }
  | { kind: "reference"; value: string }
  | { kind: "unary"; operator: string; operand: MathNode }
  | { kind: "binary"; operator: string; left: MathNode; right: MathNode }
  | { kind: "call"; name: string; arguments: MathNode[] };

type MathValue = number | null;
type MathDatumKind = "scalar" | "number" | "series";

interface MathDatum {
  kind: MathDatumKind;
  labels: Record<string, string>;
  values: MathValue[];
  times?: number[];
}

const binaryPrecedence: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  ">": 3,
  ">=": 3,
  "<": 3,
  "<=": 3,
  "+": 4,
  "-": 4,
  "*": 5,
  "/": 5,
  "%": 5,
  "**": 6,
};
const maximumConcurrentExpressionQueries = 8;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function parseDurationMilliseconds(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0 || value > Math.floor(Number.MAX_SAFE_INTEGER / 1_000)) {
      return undefined;
    }
    return value * 1_000;
  }
  if (typeof value !== "string" || !/^(?:0|(?:\d+ms)?(?:\d+y)?(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)$/.test(value)) {
    return undefined;
  }
  const units: Record<string, number> = {
    ms: 1,
    y: 365 * 24 * 60 * 60 * 1_000,
    w: 7 * 24 * 60 * 60 * 1_000,
    d: 24 * 60 * 60 * 1_000,
    h: 60 * 60 * 1_000,
    m: 60 * 1_000,
    s: 1_000,
  };
  let milliseconds = 0;
  for (const match of value.matchAll(/(\d+)(ms|y|w|d|h|m|s)/g)) {
    milliseconds += Number(match[1]) * (units[match[2]!] ?? 0);
  }
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function durationRange(value: unknown, field: string): { from: number; to: number } {
  const range = asRecord(value);
  if (!range) {
    throw new TypeError(`${field} must contain from and to durations`);
  }
  const from = parseDurationMilliseconds(range.from);
  const to = parseDurationMilliseconds(range.to);
  if (from === undefined || to === undefined || from < to) {
    throw new TypeError(`${field} must have valid durations with from greater than or equal to to`);
  }
  return { from, to };
}

function namespaceOrganizationId(namespace: string): number {
  if (namespace === "default") {
    return 1;
  }
  const match = /^org-(\d+)$/.exec(namespace);
  const organizationId = Number(match?.[1]);
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
    throw new TypeError(`Alert rule namespace ${namespace} does not identify an organization`);
  }
  return organizationId;
}

function normalizedLabels(value: unknown): Record<string, string> {
  const source = asRecord(value);
  if (!source) {
    return {};
  }
  const labels: Record<string, string> = {};
  for (const [key, labelValue] of Object.entries(source)) {
    if (typeof labelValue === "string") {
      labels[key] = labelValue;
    } else if (labelValue !== null && labelValue !== undefined) {
      labels[key] = String(labelValue);
    }
  }
  return Object.fromEntries(Object.entries(labels).sort(([left], [right]) => left.localeCompare(right)));
}

function labelsKey(labels: Record<string, string>): string {
  return JSON.stringify(Object.entries(labels).sort(([left], [right]) => left.localeCompare(right)));
}

function numericValue(value: unknown): number | null {
  if (typeof value !== "number") {
    return null;
  }
  return value;
}

function timeValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : undefined;
  }
  return undefined;
}

function isAlertInput(frame: DataFrame): boolean {
  if (!frame?.schema || !Array.isArray(frame.schema.fields) || !frame.data || !Array.isArray(frame.data.values)) {
    throw new TypeError("A data-source query returned an invalid data frame");
  }
  if (frame.data.values.length !== frame.schema.fields.length) {
    throw new TypeError("A data-source query returned mismatched data frame fields and values");
  }
  const rowCount = frame.data.values[0]?.length ?? 0;
  if (frame.data.values.some((column) => !Array.isArray(column) || column.length !== rowCount)) {
    throw new TypeError("A data-source query returned columns with different row counts");
  }
  // Neither exemplar values nor heatmap bucket coordinates are metric samples.
  return frame.schema.meta?.dataTopic !== "annotations" && frame.schema.meta?.type !== "heatmap-cells";
}

function groupTimeSeries(
  frame: DataFrame, timeIndex: number, valueIndex: number, dimensionIndexes: number[],
): Iterable<EvaluationSeries> {
  const times = frame.data.values[timeIndex]!;
  const values = frame.data.values[valueIndex]!;
  const fieldLabels = normalizedLabels(frame.schema.fields[valueIndex]!.labels);
  // Field labels override row dimensions. Repeated names share a slot so the last non-null value wins.
  const slots = new Map<string, number>();
  const dimensions: { slot: number; column: unknown[] }[] = [];
  for (const index of dimensionIndexes) {
    const name = frame.schema.fields[index]!.name;
    if (Object.hasOwn(fieldLabels, name)) {
      continue;
    }
    const slot = slots.get(name) ?? slots.size;
    slots.set(name, slot);
    dimensions.push({ slot, column: frame.data.values[index]! });
  }

  // Only materialize and sort labels once per series. The column order is fixed within this field.
  const parts = new Array<string | null>(slots.size);
  const groups = new Map<string | null, EvaluationSeries>();
  for (let row = 0; row < times.length; row += 1) {
    const time = timeValue(times[row]);
    if (time === undefined) {
      continue;
    }
    parts.fill(null);
    for (const { slot, column } of dimensions) {
      const value = column[row];
      if (value !== null && value !== undefined) {
        parts[slot] = String(value);
      }
    }
    const key = parts.length === 1 ? parts[0] ?? null : JSON.stringify(parts);
    let series = groups.get(key);
    if (!series) {
      const labels = Object.fromEntries([...slots].map(([name, slot]) => [name, parts[slot]]));
      series = { labels: normalizedLabels({ ...labels, ...fieldLabels }), times: [], values: [] };
      groups.set(key, series);
    }
    series.times?.push(time);
    series.values.push(numericValue(values[row]));
  }
  return groups.values();
}

function dataFramesToSeries(frames: DataFrame[]): EvaluationSeries[] {
  const output: EvaluationSeries[] = [];
  const unlabelled: Array<{ series: EvaluationSeries; name: string }> = [];
  const addFieldSeries = (field: DataFrameField, series: EvaluationSeries): void => {
    if (Object.keys(series.labels).length === 0) {
      unlabelled.push({ series, name: field.name });
    }
    output.push(series);
  };
  for (const frame of frames) {
    const rowCount = frame.data.values[0]?.length ?? 0;
    const timeIndexes = frame.schema.fields.flatMap((field, index) => field.type === "time" ? [index] : []);
    const numericIndexes = frame.schema.fields.flatMap((field, index) => field.type === "number" ? [index] : []);
    const timeIndex = timeIndexes[0];
    const dimensionIndexes = frame.schema.fields.flatMap((field, index) =>
      field.type !== "number" && field.type !== "time" ? [index] : [],
    );
    for (const valueIndex of numericIndexes) {
      const valueField = frame.schema.fields[valueIndex];
      const valueColumn = frame.data.values[valueIndex];
      if (!valueField || !valueColumn) {
        continue;
      }
      if (timeIndex !== undefined) {
        if (dimensionIndexes.length > 0) {
          for (const series of groupTimeSeries(frame, timeIndex, valueIndex, dimensionIndexes)) {
            addFieldSeries(valueField, series);
          }
          continue;
        }
        const timeColumn = frame.data.values[timeIndex];
        if (!timeColumn) {
          continue;
        }
        const times: number[] = [];
        const values: Array<number | null> = [];
        for (let row = 0; row < rowCount; row += 1) {
          const time = timeValue(timeColumn[row]);
          if (time === undefined) {
            continue;
          }
          times.push(time);
          values.push(numericValue(valueColumn[row]));
        }
        addFieldSeries(valueField, { labels: normalizedLabels(valueField.labels), times, values });
        continue;
      }
      if (dimensionIndexes.length > 0) {
        const fieldLabels = normalizedLabels(valueField.labels);
        for (let row = 0; row < rowCount; row += 1) {
          const labels = normalizedLabels(Object.fromEntries(dimensionIndexes.flatMap((index) => {
            const field = frame.schema.fields[index];
            const value = frame.data.values[index]?.[row];
            return field && value !== null && value !== undefined ? [[field.name, String(value)]] : [];
          })));
          const mergedLabels = { ...labels, ...fieldLabels };
          output.push({ labels: mergedLabels, values: [numericValue(valueColumn[row])] });
        }
        continue;
      }
      addFieldSeries(valueField, { labels: normalizedLabels(valueField.labels), values: valueColumn.map(numericValue) });
    }
  }
  // A single unlabelled series joins with every other series; only several of them need a name to stay apart.
  if (unlabelled.length > 1) {
    for (const { series, name } of unlabelled) {
      series.labels = { __name__: name };
    }
  }
  return output;
}

function tokenizeMath(source: string): MathToken[] {
  const tokens: MathToken[] = [];
  let index = 0;
  while (index < source.length) {
    const remaining = source.slice(index);
    const whitespace = /^\s+/.exec(remaining);
    if (whitespace) {
      index += whitespace[0].length;
      continue;
    }
    const number = /^(?:0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(remaining);
    if (number) {
      tokens.push({ kind: "number", value: number[0] });
      index += number[0].length;
      continue;
    }
    if (remaining[0] === "$") {
      const braced = /^\$\{([^}]+)\}/.exec(remaining);
      const plain = /^\$([a-zA-Z_][a-zA-Z\d_]*)/.exec(remaining);
      const reference = braced ?? plain;
      if (!reference) {
        throw new TypeError("Math expressions must reference a query such as $A");
      }
      tokens.push({ kind: "reference", value: reference[1]! });
      index += reference[0].length;
      continue;
    }
    const identifier = /^[a-zA-Z_][a-zA-Z\d_]*/.exec(remaining);
    if (identifier) {
      tokens.push({ kind: "identifier", value: identifier[0] });
      index += identifier[0].length;
      continue;
    }
    const operator = ["**", ">=", "<=", "==", "!=", "&&", "||"].find((candidate) => remaining.startsWith(candidate)) ??
      (["+", "-", "*", "/", "%", ">", "<", "!"].find((candidate) => remaining.startsWith(candidate)) ?? "");
    if (operator) {
      tokens.push({ kind: "operator", value: operator });
      index += operator.length;
      continue;
    }
    const punctuation = ["(", ")", ","].find((candidate) => remaining.startsWith(candidate));
    if (punctuation) {
      tokens.push({ kind: "punctuation", value: punctuation });
      index += punctuation.length;
      continue;
    }
    throw new TypeError(`Math expression contains unsupported character ${remaining[0]}`);
  }
  return tokens;
}

class MathParser {
  private readonly tokens: MathToken[];
  private position = 0;
  readonly references = new Set<string>();

  constructor(source: string) {
    this.tokens = tokenizeMath(source);
  }

  parse(): MathNode {
    const node = this.parseExpression(0);
    if (this.position !== this.tokens.length) {
      throw new TypeError(`Math expression has unexpected token ${this.tokens[this.position]?.value ?? ""}`);
    }
    return node;
  }

  private parseExpression(minimumPrecedence: number): MathNode {
    let left = this.parsePrefix();
    while (true) {
      const token = this.tokens[this.position];
      const precedence = token?.kind === "operator" ? binaryPrecedence[token.value] : undefined;
      if (precedence === undefined || precedence < minimumPrecedence) {
        return left;
      }
      if (!token) {
        return left;
      }
      this.position += 1;
      const right = this.parseExpression(precedence + 1);
      left = { kind: "binary", operator: token.value, left, right };
    }
  }

  private parsePrefix(): MathNode {
    const token = this.tokens[this.position];
    if (!token) {
      throw new TypeError("Math expression ended before an operand");
    }
    this.position += 1;
    if (token.kind === "number") {
      const value = token.value.startsWith("0x") || token.value.startsWith("0X")
        ? Number.parseInt(token.value.slice(2), 16)
        : /^0[0-7]+$/.test(token.value)
          ? Number.parseInt(token.value, 8)
          : Number(token.value);
      if (!Number.isFinite(value)) {
        throw new TypeError("Math expression contains an invalid number");
      }
      return { kind: "number", value };
    }
    if (token.kind === "reference") {
      this.references.add(token.value);
      return { kind: "reference", value: token.value };
    }
    if (token.kind === "operator" && ["-", "!"].includes(token.value)) {
      return { kind: "unary", operator: token.value, operand: this.parsePrefix() };
    }
    if (token.kind === "punctuation" && token.value === "(") {
      const expression = this.parseExpression(0);
      this.expect(")");
      return expression;
    }
    if (token.kind === "identifier") {
      this.expect("(");
      const args: MathNode[] = [];
      if (!this.consume(")")) {
        do {
          args.push(this.parseExpression(0));
        } while (this.consume(","));
        this.expect(")");
      }
      return { kind: "call", name: token.value, arguments: args };
    }
    throw new TypeError(`Math expression cannot use ${token.value} as an operand`);
  }

  private consume(value: string): boolean {
    if (this.tokens[this.position]?.value !== value) {
      return false;
    }
    this.position += 1;
    return true;
  }

  private expect(value: string): void {
    if (!this.consume(value)) {
      throw new TypeError(`Math expression expected ${value}`);
    }
  }
}

function applyUnaryMathOperator(operator: string, value: MathValue): MathValue {
  if (value === null) {
    return null;
  }
  if (Number.isNaN(value)) {
    return Number.NaN;
  }
  if (operator === "!") {
    return value === 0 ? 1 : 0;
  }
  if (operator === "-") {
    return -value;
  }
  throw new TypeError(`Math operator ${operator} is not supported`);
}

function applyBinaryMathOperator(operator: string, left: MathValue, right: MathValue): MathValue {
  if (left === null || right === null) {
    return null;
  }
  if (operator === "||" && left !== 0) {
    return 1;
  }
  if (operator === "&&" && left === 0) {
    return 0;
  }
  if (Number.isNaN(left) || Number.isNaN(right)) {
    return Number.NaN;
  }
  switch (operator) {
    case "+": return left + right;
    case "-": return left - right;
    case "*": return left * right;
    case "/": return left / right;
    case "%": return left % right;
    case "**": return left ** right;
    case ">": return left > right ? 1 : 0;
    case ">=": return left >= right ? 1 : 0;
    case "<": return left < right ? 1 : 0;
    case "<=": return left <= right ? 1 : 0;
    case "==": return left === right ? 1 : 0;
    case "!=": return left !== right ? 1 : 0;
    case "&&": return right !== 0 ? 1 : 0;
    case "||": return right !== 0 ? 1 : 0;
    default: throw new TypeError(`Math operator ${operator} is not supported`);
  }
}

function applyMathFunction(name: string, args: MathValue[]): MathValue {
  if (["inf", "infn", "nan", "null"].includes(name)) {
    if (args.length !== 0) {
      throw new TypeError(`Math function ${name} does not accept arguments`);
    }
    if (name === "inf") {
      return Number.POSITIVE_INFINITY;
    }
    if (name === "infn") {
      return Number.NEGATIVE_INFINITY;
    }
    return name === "nan" ? Number.NaN : null;
  }
  if (args.length !== 1) {
    throw new TypeError(`Math function ${name} requires one argument`);
  }
  const value = args[0] ?? null;
  if (name === "is_null") {
    return value === null ? 1 : 0;
  }
  if (name === "is_number") {
    return value !== null && Number.isFinite(value) ? 1 : 0;
  }
  if (value === null) {
    return Number.NaN;
  }
  switch (name) {
    case "abs": return Math.abs(value);
    case "ceil": return Math.ceil(value);
    case "floor": return Math.floor(value);
    case "is_inf": return Number.isFinite(value) ? 0 : Number.isNaN(value) ? 0 : 1;
    case "is_nan": return Number.isNaN(value) ? 1 : 0;
    case "log": return Math.log(value);
    case "round": return value < 0 ? -Math.floor(-value + 0.5) : Math.floor(value + 0.5);
    default: throw new TypeError(`Math function ${name} is not supported`);
  }
}

function labelSubset(subset: Record<string, string>, superset: Record<string, string>): boolean {
  return Object.entries(subset).every(([key, value]) => superset[key] === value);
}

function joinedLabels(left: Record<string, string>, right: Record<string, string>): Record<string, string> | undefined {
  if (labelSubset(left, right)) {
    return right;
  }
  if (labelSubset(right, left)) {
    return left;
  }
  return undefined;
}

function mathJoinCandidates(left: MathDatum[], right: MathDatum[]): (datum: MathDatum) => MathDatum[] {
  if (left.length <= 1 || right.length <= 1) {
    return () => right;
  }

  // A subset match must agree on every label present throughout both inputs.
  // Keep the full subset check for labels that occur on only some series.
  const sharedKeys = Object.keys(left[0]!.labels).filter((key) =>
    left.every(({ labels }) => Object.hasOwn(labels, key)) && right.every(({ labels }) => Object.hasOwn(labels, key)),
  );
  if (sharedKeys.length === 0) {
    return () => right;
  }

  const joinKey = ({ labels }: MathDatum): string => JSON.stringify(sharedKeys.map((key) => labels[key]));
  const groups = new Map<string, MathDatum[]>();
  for (const datum of right) {
    const key = joinKey(datum);
    const group = groups.get(key);
    if (group) {
      group.push(datum);
    } else {
      groups.set(key, [datum]);
    }
  }
  return (datum) => groups.get(joinKey(datum)) ?? [];
}

function datumValueAt(datum: MathDatum, index: number): MathValue {
  return datum.values[index] ?? null;
}

function binaryMathDatum(left: MathDatum, right: MathDatum, operator: string, labels: Record<string, string>): MathDatum {
  const kind: MathDatumKind = left.kind === "series" || right.kind === "series"
    ? "series"
    : left.kind === "number" || right.kind === "number"
      ? "number"
      : "scalar";
  if (left.kind === "series" && right.kind === "series") {
    const rightIndexes = new Map<number, number>();
    right.times?.forEach((time, index) => rightIndexes.set(time, index));
    const times: number[] = [];
    const values: MathValue[] = [];
    left.times?.forEach((time, index) => {
      const rightIndex = rightIndexes.get(time);
      if (rightIndex !== undefined) {
        times.push(time);
        values.push(applyBinaryMathOperator(operator, datumValueAt(left, index), datumValueAt(right, rightIndex)));
      }
    });
    return { kind, labels, times, values };
  }
  if (left.kind === "series") {
    const rightValue = right.values.at(-1) ?? null;
    return {
      kind,
      labels,
      values: left.values.map((value) => applyBinaryMathOperator(operator, value, rightValue)),
      ...(left.times === undefined ? {} : { times: left.times }),
    };
  }
  if (right.kind === "series") {
    const leftValue = left.values.at(-1) ?? null;
    return {
      kind,
      labels,
      values: right.values.map((value) => applyBinaryMathOperator(operator, leftValue, value)),
      ...(right.times === undefined ? {} : { times: right.times }),
    };
  }
  return {
    kind,
    labels,
    values: [applyBinaryMathOperator(operator, left.values.at(-1) ?? null, right.values.at(-1) ?? null)],
  };
}

function evaluateMathAst(node: MathNode, inputs: Map<string, EvaluationSeries[]>): MathDatum[] {
  if (node.kind === "number") {
    return [{ kind: "scalar", labels: {}, values: [node.value] }];
  }
  if (node.kind === "reference") {
    const series = inputs.get(node.value);
    if (!series) {
      throw new TypeError(`Math expression references unavailable query ${node.value}`);
    }
    return series.map((item) => ({
      kind: item.times === undefined ? "number" : "series",
      labels: item.labels,
      values: item.values,
      ...(item.times === undefined ? {} : { times: item.times }),
    }));
  }
  if (node.kind === "unary") {
    return evaluateMathAst(node.operand, inputs).map((datum) => ({
      ...datum,
      values: datum.values.map((value) => applyUnaryMathOperator(node.operator, value)),
    }));
  }
  if (node.kind === "call") {
    if (["inf", "infn", "nan", "null"].includes(node.name)) {
      return [{ kind: "scalar", labels: {}, values: [applyMathFunction(node.name, [])] }];
    }
    if (node.arguments.length !== 1) {
      throw new TypeError(`Math function ${node.name} requires one argument`);
    }
    return evaluateMathAst(node.arguments[0]!, inputs).map((datum) => ({
      ...datum,
      values: datum.values.map((value) => applyMathFunction(node.name, [value])),
    }));
  }
  const left = evaluateMathAst(node.left, inputs);
  const right = evaluateMathAst(node.right, inputs);
  const candidates = mathJoinCandidates(left, right);
  const output: MathDatum[] = [];
  for (const leftDatum of left) {
    for (const rightDatum of candidates(leftDatum)) {
      const labels = joinedLabels(leftDatum.labels, rightDatum.labels);
      if (labels !== undefined) {
        output.push(binaryMathDatum(leftDatum, rightDatum, node.operator, labels));
      }
    }
  }
  if (output.length === 0 && left.length === 1 && right.length === 1) {
    output.push(binaryMathDatum(left[0]!, right[0]!, node.operator, {}));
  }
  return output;
}

function mathSeries(node: MathNode, dependencies: string[], inputs: Map<string, EvaluationSeries[]>): EvaluationSeries[] {
  for (const refId of dependencies) {
    if (!inputs.has(refId)) {
      throw new TypeError(`Math expression references unavailable query ${refId}`);
    }
  }
  return evaluateMathAst(node, inputs).map(({ labels, values, times }) => ({
    labels,
    values,
    ...(times === undefined ? {} : { times }),
  }));
}

function expressionReference(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${field} requires an input expression reference`);
  }
  const trimmed = value.trim();
  const refId = trimmed.startsWith("$") ? trimmed.slice(1) : trimmed;
  if (!refId || /\s/.test(refId)) {
    throw new TypeError(`${field} requires a query reference`);
  }
  return refId;
}

// Spreading a long series into Math.min or Math.max overflows the call stack.
function minimumValue(values: readonly number[]): number {
  return values.reduce((minimum, value) => Math.min(minimum, value), Number.POSITIVE_INFINITY);
}

function maximumValue(values: readonly number[]): number {
  return values.reduce((maximum, value) => Math.max(maximum, value), Number.NEGATIVE_INFINITY);
}

function reducerValue(values: Array<number | null>, reducer: string, mode: string, replacement: number): number | null {
  const normalizedMode = mode || "strict";
  const isNonNumber = (value: number | null): boolean => value === null || !Number.isFinite(value);
  const valuesForReduction = normalizedMode === "dropNN"
    ? values.filter((value) => !isNonNumber(value))
    : normalizedMode === "replaceNN"
      ? values.map((value) => isNonNumber(value) ? replacement : value as number)
      : values;
  const strictInvalid = normalizedMode === "strict" && values.some((value) => value === null || (typeof value === "number" && Number.isNaN(value)));
  const mapOutput = (value: number): number | null => {
    if (Number.isNaN(value) && normalizedMode === "dropNN") {
      return null;
    }
    if (Number.isNaN(value) && normalizedMode === "replaceNN") {
      return replacement;
    }
    return value;
  };
  const numericValues = valuesForReduction as number[];
  switch (reducer.toLowerCase()) {
    case "count":
      return normalizedMode === "dropNN" ? valuesForReduction.length : values.length;
    case "last": {
      if (normalizedMode === "strict") {
        return values.length === 0 ? Number.NaN : values.at(-1)!;
      }
      return mapOutput(numericValues.at(-1) ?? Number.NaN);
    }
    case "sum": {
      if (strictInvalid) {
        return Number.NaN;
      }
      return numericValues.reduce((total, value) => total + value, 0);
    }
    case "mean": {
      if (strictInvalid) {
        return Number.NaN;
      }
      const sum = numericValues.reduce((total, value) => total + value, 0);
      return mapOutput(sum / numericValues.length);
    }
    case "min": {
      if (strictInvalid || valuesForReduction.length === 0) {
        return normalizedMode === "strict" ? Number.NaN : mapOutput(Number.NaN);
      }
      return minimumValue(numericValues);
    }
    case "max": {
      if (strictInvalid || valuesForReduction.length === 0) {
        return normalizedMode === "strict" ? Number.NaN : mapOutput(Number.NaN);
      }
      return maximumValue(numericValues);
    }
    case "median": {
      if (strictInvalid || valuesForReduction.length === 0) {
        return normalizedMode === "strict" ? Number.NaN : mapOutput(Number.NaN);
      }
      const sorted = [...numericValues].sort((left, right) => left - right);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0
        ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
        : sorted[middle] ?? Number.NaN;
    }
    default:
      throw new TypeError(`Reduce function ${reducer} is not supported`);
  }
}

function reduceSeries(input: EvaluationSeries[], model: Record<string, unknown>): EvaluationSeries[] {
  const expression = typeof model.expression === "string" ? model.expression : "";
  if (!expression) {
    throw new TypeError("Reduce expressions require an input expression");
  }
  const reducer = typeof model.reducer === "string" ? model.reducer : "";
  if (!reducer) {
    throw new TypeError("Reduce expressions require a reducer");
  }
  if (!["last", "min", "max", "mean", "sum", "count", "median"].includes(reducer.toLowerCase())) {
    throw new TypeError(`Reduce function ${reducer} is not supported`);
  }
  if (model.settings !== undefined && !asRecord(model.settings)) {
    throw new TypeError("Reduce settings must be an object");
  }
  const settings = asRecord(model.settings) ?? {};
  if (settings.mode !== undefined && typeof settings.mode !== "string") {
    throw new TypeError("Reduce mode must be a string");
  }
  const mode = typeof settings.mode === "string" ? settings.mode : "";
  if (!["", "dropNN", "strict", "replaceNN"].includes(mode)) {
    throw new TypeError(`Reduce mode ${mode} is not supported`);
  }
  if (mode === "replaceNN" && (typeof settings.replaceWithValue !== "number" || !Number.isFinite(settings.replaceWithValue))) {
    throw new TypeError("Replace non-number reduce mode requires a finite replaceWithValue");
  }
  const replacement = typeof settings.replaceWithValue === "number" && Number.isFinite(settings.replaceWithValue)
    ? settings.replaceWithValue
    : 0;
  return input.flatMap((item) => {
    if (item.times === undefined) {
      const value = item.values.at(-1) ?? null;
      if (mode === "dropNN" && (value === null || !Number.isFinite(value))) {
        return [];
      }
      const outputValue = mode === "replaceNN" && (value === null || !Number.isFinite(value)) ? replacement : value;
      return [{ labels: item.labels, values: [outputValue] }];
    }
    return [{
      labels: item.labels,
      values: [reducerValue(item.values, reducer, mode, replacement)],
    }];
  });
}

function resampleReducer(values: MathValue[], reducer: string): MathValue {
  if (reducer === "last") {
    return values.at(-1) ?? null;
  }
  if (values.some((value) => value === null || (typeof value === "number" && Number.isNaN(value)))) {
    return Number.NaN;
  }
  const numbers = values as number[];
  switch (reducer) {
    case "min": return minimumValue(numbers);
    case "max": return maximumValue(numbers);
    case "mean": return numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
    case "sum": return numbers.reduce((sum, value) => sum + value, 0);
    default: throw new TypeError(`Resample downsampler ${reducer} is not supported`);
  }
}

function resampleSeries(
  input: EvaluationSeries[],
  model: Record<string, unknown>,
  scheduledAt: number,
  range: { from: number; to: number },
): EvaluationSeries[] {
  const interval = parseDurationMilliseconds(model.window);
  if (interval === undefined || interval <= 0) {
    throw new TypeError("Resample expressions require a positive window duration");
  }
  const downsampler = typeof model.downsampler === "string" ? model.downsampler : "";
  if (!["last", "min", "max", "mean", "sum"].includes(downsampler)) {
    throw new TypeError(`Resample downsampler ${downsampler || "(empty)"} is not supported`);
  }
  const configuredUpsampler = typeof model.upsampler === "string" ? model.upsampler : "";
  const upsampler = configuredUpsampler === "backfill" ? "backfilling" : configuredUpsampler;
  if (!["pad", "backfilling", "fillna"].includes(upsampler)) {
    throw new TypeError(`Resample upsampler ${configuredUpsampler || "(empty)"} is not supported`);
  }
  const from = scheduledAt - range.from;
  const to = scheduledAt - range.to;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to) {
    throw new TypeError("Resample expression has an invalid evaluation time range");
  }
  const newSeriesLength = Math.floor((to - from) / interval);
  if (newSeriesLength <= 0) {
    throw new TypeError("Resample time range must be at least one window long");
  }
  if (newSeriesLength > 1_000_000) {
    throw new TypeError("Resample output exceeds Grafana's maximum series length");
  }
  return input.map((item) => {
    if (item.times === undefined) {
      throw new TypeError("Resample expressions can only use time series input");
    }
    const sorted = item.times.map((time, index) => ({ time, value: item.values[index] ?? null }))
      .sort((left, right) => left.time - right.time);
    const times: number[] = [];
    const values: MathValue[] = [];
    let inputIndex = 0;
    let lastSeen: MathValue = null;
    for (let index = 0; index <= newSeriesLength; index += 1) {
      const time = from + index * interval;
      const windowValues: MathValue[] = [];
      while (inputIndex < sorted.length && sorted[inputIndex]!.time <= time) {
        const value = sorted[inputIndex]!.value;
        windowValues.push(value);
        lastSeen = value;
        inputIndex += 1;
      }
      let value: MathValue;
      if (windowValues.length === 0) {
        if (upsampler === "pad") {
          value = lastSeen;
        } else if (upsampler === "backfilling") {
          value = sorted[inputIndex]?.value ?? null;
        } else {
          value = null;
        }
      } else if (windowValues.length === 1) {
        value = windowValues[0] ?? null;
      } else {
        value = resampleReducer(windowValues, downsampler);
      }
      times.push(time);
      values.push(value);
    }
    return { labels: item.labels, times, values };
  });
}

function classicReducerValue(values: MathValue[], reducer: string): MathValue {
  if (values.length === 0) {
    return null;
  }
  const numeric = values.filter((value): value is number => value !== null && !Number.isNaN(value));
  switch (reducer) {
    case "avg":
      return numeric.length > 0 ? numeric.reduce((sum, value) => sum + value, 0) / numeric.length : null;
    case "sum":
      return numeric.length > 0 ? numeric.reduce((sum, value) => sum + value, 0) : null;
    case "min":
      return numeric.length > 0 ? minimumValue(numeric) : null;
    case "max":
      return numeric.length > 0 ? maximumValue(numeric) : null;
    case "count":
      return values.length;
    case "last":
      return numeric.at(-1) ?? null;
    case "median": {
      if (numeric.length === 0) {
        return null;
      }
      const sorted = [...numeric].sort((left, right) => left - right);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0
        ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
        : sorted[middle] ?? null;
    }
    case "diff":
      return numeric.length > 0 ? (numeric.at(-1) ?? 0) - (numeric[0] ?? 0) : null;
    case "diff_abs":
      return numeric.length > 0 ? Math.abs((numeric.at(-1) ?? 0) - (numeric[0] ?? 0)) : null;
    case "percent_diff": {
      if (numeric.length === 0) {
        return null;
      }
      const oldest = numeric[0] ?? 0;
      return ((numeric.at(-1) ?? 0) - oldest) / Math.abs(oldest) * 100;
    }
    case "percent_diff_abs": {
      if (numeric.length === 0) {
        return null;
      }
      const oldest = numeric[0] ?? 0;
      return Math.abs(((numeric.at(-1) ?? 0) - oldest) / oldest * 100);
    }
    case "count_non_null":
      return numeric.length > 0 ? numeric.length : null;
    default:
      throw new TypeError(`Classic condition reducer ${reducer} is not supported`);
  }
}

function classicEvaluatorResult(value: MathValue, evaluatorType: string, params: number[]): boolean {
  const first = params[0];
  const second = params[1];
  if (evaluatorType === "no_value") {
    return value === null;
  }
  if (value === null || Number.isNaN(value)) {
    return false;
  }
  switch (evaluatorType) {
    case "gt": return first !== undefined && value > first;
    case "gte": return first !== undefined && value >= first;
    case "lt": return first !== undefined && value < first;
    case "lte": return first !== undefined && value <= first;
    case "eq": return first !== undefined && value === first;
    case "ne": return first !== undefined && value !== first;
    case "within_range": return first !== undefined && second !== undefined && value > Math.min(first, second) && value < Math.max(first, second);
    case "outside_range": return first !== undefined && second !== undefined && (value < Math.min(first, second) || value > Math.max(first, second));
    case "within_range_included": return first !== undefined && second !== undefined && value >= Math.min(first, second) && value <= Math.max(first, second);
    case "outside_range_included": return first !== undefined && second !== undefined && (value <= Math.min(first, second) || value >= Math.max(first, second));
    default: throw new TypeError(`Classic condition evaluator ${evaluatorType} is not supported`);
  }
}

function classicConditionsSeries(inputs: Map<string, EvaluationSeries[]>, model: Record<string, unknown>): EvaluationSeries[] {
  if (model.conditions !== undefined && !Array.isArray(model.conditions)) {
    throw new TypeError("Classic condition expressions require a conditions array");
  }
  const conditions = Array.isArray(model.conditions) ? model.conditions : [];
  let isFiring = false;
  let isNoData = false;
  for (let index = 0; index < conditions.length; index += 1) {
    const condition = asRecord(conditions[index]);
    const query = asRecord(condition?.query);
    const queryParams = query?.params;
    const refId = Array.isArray(queryParams) && typeof queryParams[0] === "string" ? queryParams[0] : "";
    const evaluator = asRecord(condition?.evaluator);
    const evaluatorType = typeof evaluator?.type === "string" ? evaluator.type : "";
    const rawParams = evaluator?.params;
    if (rawParams !== undefined && (!Array.isArray(rawParams) || rawParams.some((value) => typeof value !== "number" || !Number.isFinite(value)))) {
      throw new TypeError(`Classic condition ${index + 1} evaluator parameters must be finite numbers`);
    }
    const params = (rawParams ?? []) as number[];
    const reducer = asRecord(condition?.reducer);
    const reducerType = typeof reducer?.type === "string" ? reducer.type : "";
    if (!refId || !evaluatorType || !reducerType) {
      throw new TypeError(`Classic condition ${index + 1} has invalid query, reducer, or evaluator settings`);
    }
    if (!["avg", "sum", "min", "max", "count", "last", "median", "diff", "diff_abs", "percent_diff", "percent_diff_abs", "count_non_null"].includes(reducerType)) {
      throw new TypeError(`Classic condition reducer ${reducerType} is not supported`);
    }
    if (!["gt", "lt", "eq", "ne", "gte", "lte", "within_range", "outside_range", "within_range_included", "outside_range_included", "no_value"].includes(evaluatorType)) {
      throw new TypeError(`Classic condition evaluator ${evaluatorType} is not supported`);
    }
    const rangeEvaluators = new Set(["within_range", "outside_range", "within_range_included", "outside_range_included"]);
    const expectedParams = rangeEvaluators.has(evaluatorType) ? 2 : evaluatorType === "no_value" ? 0 : 1;
    if ((evaluatorType !== "no_value" && params.length < expectedParams) ||
        (rangeEvaluators.has(evaluatorType) && params.length !== 2)) {
      throw new TypeError(`Classic condition evaluator ${evaluatorType} has an invalid parameter count`);
    }
    const values = inputs.get(refId) ?? [];
    let conditionFiring = false;
    let noDataCount = 0;
    let conditionNoData = false;
    if (values.length === 0 && evaluatorType === "no_value") {
      conditionFiring = true;
    } else {
      for (const item of values) {
        const value = item.times === undefined
          ? item.values.at(-1) ?? null
          : classicReducerValue(item.values, reducerType);
        if (classicEvaluatorResult(value, evaluatorType, params)) {
          conditionFiring = true;
        } else if (value === null) {
          noDataCount += 1;
        }
      }
      conditionNoData = noDataCount === values.length;
    }
    if (index === 0) {
      isFiring = conditionFiring;
      isNoData = conditionNoData;
      continue;
    }
    const operator = asRecord(condition?.operator)?.type;
    if (operator !== "and" && operator !== "or" && operator !== "logic-or") {
      throw new TypeError(`Classic condition ${index + 1} has an unsupported logical operator`);
    }
    if (isFiring && operator === "logic-or") {
      break;
    }
    const useOr = operator === "or" || operator === "logic-or";
    isFiring = useOr ? isFiring || conditionFiring : isFiring && conditionFiring;
    isNoData = useOr ? isNoData || conditionNoData : isNoData && conditionNoData;
  }
  return [{ labels: {}, values: [isNoData ? null : isFiring ? 1 : 0] }];
}

function thresholdValue(value: number, evaluatorType: string, params: number[]): boolean {
  const first = params[0];
  const second = params[1];
  switch (evaluatorType) {
    case "gt": return first !== undefined && value > first;
    case "gte": return first !== undefined && value >= first;
    case "lt": return first !== undefined && value < first;
    case "lte": return first !== undefined && value <= first;
    case "eq": return first !== undefined && value === first;
    case "ne": return first !== undefined && value !== first;
    case "within_range": return first !== undefined && second !== undefined && value > first && value < second;
    case "outside_range": return first !== undefined && second !== undefined && (value < first || value > second);
    case "within_range_included":
    case "within_range_inclusive": return first !== undefined && second !== undefined && value >= first && value <= second;
    case "outside_range_included":
    case "outside_range_inclusive": return first !== undefined && second !== undefined && (value <= first || value >= second);
    default: throw new TypeError(`Threshold evaluator ${evaluatorType} is not supported`);
  }
}

const thresholdRangeEvaluators = new Set([
  "within_range", "outside_range", "within_range_included", "outside_range_included", "within_range_inclusive", "outside_range_inclusive",
]);

function thresholdEvaluator(value: unknown): (sample: number) => boolean {
  const evaluator = asRecord(value);
  const evaluatorType = evaluator?.type;
  const rawParams = evaluator?.params;
  if (typeof evaluatorType !== "string" || !Array.isArray(rawParams) || rawParams.some((param) => typeof param !== "number" || !Number.isFinite(param))) {
    throw new TypeError("Threshold expressions require a numeric evaluator");
  }
  const params = rawParams as number[];
  const expectedParameterCount = thresholdRangeEvaluators.has(evaluatorType) ? 2 : 1;
  if (params.length !== expectedParameterCount) {
    throw new TypeError(`Threshold evaluator ${evaluatorType} requires ${expectedParameterCount} numeric parameters`);
  }
  return (sample) => thresholdValue(sample, evaluatorType, params);
}

function thresholdSeries(
  input: EvaluationSeries[],
  model: Record<string, unknown>,
  wasAlerting: (labels: Record<string, string>) => boolean,
): EvaluationSeries[] {
  const conditions = model.conditions;
  if (!Array.isArray(conditions) || conditions.length !== 1) {
    throw new TypeError("Threshold expressions require exactly one condition");
  }
  const condition = asRecord(conditions[0]);
  const alerts = thresholdEvaluator(condition?.evaluator);
  const recovers = condition?.unloadEvaluator === undefined || condition.unloadEvaluator === null
    ? undefined
    : thresholdEvaluator(condition.unloadEvaluator);
  return input.map((item) => {
    // An alerting series stays alerting until it meets the recovery threshold.
    const exceeds = recovers && wasAlerting(item.labels) ? (value: number) => !recovers(value) : alerts;
    return {
      ...item,
      values: item.values.map((value) => value === null ? null : exceeds(value) ? 1 : 0),
    };
  });
}

function expressionEntry(refId: string, value: unknown): ExpressionEntry {
  const expression = asRecord(value);
  const model = asRecord(expression?.model);
  if (!expression || !model) {
    throw new TypeError(`Alert expression ${refId} must contain a model`);
  }
  const dataSourceUid = typeof expression.datasourceUID === "string" ? expression.datasourceUID : undefined;
  const expressionType = model.type;
  const isExpression = dataSourceUid === "__expr__" ||
    (dataSourceUid === undefined && ["reduce", "threshold", "math", "resample", "classic_conditions", "sql"].includes(String(expressionType)));
  const queryType = typeof expression.queryType === "string" ? expression.queryType : "";
  const source = expression.source === true;
  const entry: ExpressionEntry = {
    refId,
    model,
    ...(dataSourceUid === undefined ? {} : { dataSourceUid }),
    queryType,
    isExpression,
    source,
    dependencies: [],
  };
  if (!isExpression) {
    if (!dataSourceUid) {
      throw new TypeError(`Query expression ${refId} requires a data source UID`);
    }
    const range = durationRange(expression.relativeTimeRange, `Alert expression ${refId} relativeTimeRange`);
    entry.from = String(range.from);
    entry.to = String(range.to);
    return entry;
  }
  if (typeof expressionType !== "string") {
    throw new TypeError(`Expression ${refId} requires a type`);
  }
  if (expressionType === "math") {
    const sourceExpression = model.expression;
    if (typeof sourceExpression !== "string" || !sourceExpression.trim()) {
      throw new TypeError(`Math expression ${refId} requires an expression string`);
    }
    const parser = new MathParser(sourceExpression);
    entry.math = parser.parse();
    entry.dependencies = [...parser.references];
    return entry;
  }
  if (expressionType === "resample") {
    entry.dependencies = [expressionReference(model.expression, `Resample expression ${refId}`)];
    entry.evaluationRange = durationRange(expression.relativeTimeRange, `Resample expression ${refId} relativeTimeRange`);
    return entry;
  }
  if (expressionType === "sql") {
    if (typeof model.expression !== "string" || !model.expression.trim()) {
      throw new TypeError(`SQL expression ${refId} requires a query string`);
    }
    if (model.format !== undefined && model.format !== "alerting") {
      throw new TypeError(`SQL expression ${refId} must use alerting format`);
    }
    entry.evaluationRange = durationRange(expression.relativeTimeRange, `SQL expression ${refId} relativeTimeRange`);
    return entry;
  }
  if (expressionType === "classic_conditions") {
    const conditions = Array.isArray(model.conditions) ? model.conditions : [];
    entry.dependencies = conditions.flatMap((rawCondition) => {
      const condition = asRecord(rawCondition);
      const query = asRecord(condition?.query);
      const params = query?.params;
      const refId = Array.isArray(params) && typeof params[0] === "string" ? params[0] : undefined;
      if (!refId) {
        throw new TypeError(`Classic condition expression ${refId ?? ""} requires a query reference`);
      }
      return [refId];
    });
    return entry;
  }
  if (["reduce", "threshold"].includes(expressionType)) {
    entry.dependencies = [expressionReference(model.expression, `${expressionType} expression ${refId}`)];
    return entry;
  }
  throw new TypeError(`Alert expression type ${expressionType} is not supported`);
}

function lastValue(item: EvaluationSeries): number | null {
  return item.values.at(-1) ?? null;
}

function addExpressionValues(
  instances: Map<string, AlertInstanceEvaluation>,
  refId: string,
  series: EvaluationSeries[],
): void {
  const setValue = (instance: AlertInstanceEvaluation, value: number | null): void => {
    if (value !== null && Number.isFinite(value)) {
      instance.values ??= {};
      instance.values[refId] = value;
    }
  };
  const first = series[0];
  if (series.length === 1 && first && Object.keys(first.labels).length === 0) {
    const value = lastValue(first);
    for (const instance of instances.values()) {
      setValue(instance, value);
    }
    return;
  }

  // The first matching series wins, even if its last value is missing.
  const matched = new Set<string>();
  for (const item of series) {
    const key = labelsKey(item.labels);
    const instance = instances.get(key);
    if (!instance || matched.has(key)) {
      continue;
    }
    matched.add(key);
    setValue(instance, lastValue(item));
    if (matched.size === instances.size) {
      break;
    }
  }
}

function redactSecrets(message: string, secureJsonData: Record<string, string>): string {
  let redacted = message;
  for (const secret of Object.values(secureJsonData)) {
    if (secret) {
      redacted = redacted.split(secret).join("[redacted]");
    }
  }
  return redacted;
}

export interface DataSourceAlertRuleEvaluationProviderOptions {
  dataSources: DataSourceStore;
  queryRegistry: DataSourceQueryRegistry;
  maxDataPoints?: number;
  intervalMs?: number;
  maxSqlInputCells?: number;
  maxSqlOutputCells?: number;
  maxSqlQueryLength?: number;
  sqlTimeoutMs?: number;
}

export class DataSourceAlertRuleEvaluationProvider implements AlertRuleEvaluationProvider {
  private readonly maxDataPoints: number;
  private readonly intervalMs: number;
  private readonly sqlLimits: AlertSqlLimits;

  constructor(private readonly options: DataSourceAlertRuleEvaluationProviderOptions) {
    this.maxDataPoints = options.maxDataPoints ?? 43_200;
    this.intervalMs = options.intervalMs ?? 1_000;
    if (!Number.isSafeInteger(this.maxDataPoints) || this.maxDataPoints <= 0) {
      throw new TypeError("Alert query maxDataPoints must be a positive integer");
    }
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs <= 0) {
      throw new TypeError("Alert query intervalMs must be a positive integer");
    }
    this.sqlLimits = {
      maxInputCells: options.maxSqlInputCells ?? 100_000,
      maxOutputCells: options.maxSqlOutputCells ?? 100_000,
      maxQueryLength: options.maxSqlQueryLength ?? 10_000,
      timeoutMs: options.sqlTimeoutMs ?? 10_000,
    };
    for (const [name, value] of Object.entries(this.sqlLimits)) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`Alert SQL ${name} must be a non-negative integer`);
      }
    }
  }

  async evaluate(context: AlertRuleEvaluationContext): Promise<AlertRuleEvaluationResult> {
    context.signal.throwIfAborted();
    const expressionMap = asRecord(context.rule.spec.expressions);
    if (!expressionMap) {
      throw new TypeError("Alert rule expressions must be an object");
    }
    const entries = Object.entries(expressionMap).map(([refId, value]) => expressionEntry(refId, value));
    const sqlEntries = entries.filter((entry) => entry.isExpression && entry.model.type === "sql");
    if (sqlEntries.length > 1) {
      throw new TypeError("Alert rules can contain only one SQL expression");
    }
    const sqlEntry = sqlEntries[0];
    if (sqlEntry) {
      sqlEntry.dependencies = entries.filter((entry) => !entry.isExpression).map((entry) => entry.refId);
      for (const entry of entries) {
        if (entry !== sqlEntry && entry.dependencies.includes(sqlEntry.refId)) {
          throw new TypeError(`Alert expression ${entry.refId} cannot reference SQL expression ${sqlEntry.refId}`);
        }
      }
    }
    const source = entries.find((entry) => entry.source);
    if (!source) {
      throw new TypeError("Alert rule must identify one source expression");
    }
    const entryByRef = new Map(entries.map((entry) => [entry.refId, entry]));
    for (const entry of entries) {
      for (const dependency of entry.dependencies) {
        if (!entryByRef.has(dependency)) {
          throw new TypeError(`Alert expression ${entry.refId} references missing expression ${dependency}`);
        }
      }
    }
    const organizationId = namespaceOrganizationId(context.namespace);
    const staticLabels = normalizedLabels(context.rule.spec.labels);
    // States that the no-data or error policy caused say nothing about the threshold, unless they kept an earlier state.
    const alertingLabels = new Set(context.previousInstances
      .filter(({ state, evaluationCause, stateReason }) =>
        (state === "Firing" || state === "Pending") && (evaluationCause === undefined || stateReason === "KeepLast"))
      .map(({ labels }) => labelsKey(labels)));
    const wasAlerting = (labels: Record<string, string>): boolean => alertingLabels.has(labelsKey({ ...labels, ...staticLabels }));
    const evaluated = new Map<string, EvaluationSeries[]>();
    const evaluatedFrames = new Map<string, DataFrame[]>();
    const warnings: string[] = [];
    const pending = new Set(entries);
    while (pending.size > 0) {
      context.signal.throwIfAborted();
      const ready = [...pending].filter((entry) => entry.dependencies.every((dependency) => evaluated.has(dependency)));
      if (ready.length === 0) {
        throw new TypeError("Alert expressions contain a circular dependency");
      }
      const evaluateEntry = async (entry: ExpressionEntry): Promise<void> => {
        const modelType = entry.model.type;
        let output: EvaluationSeries[];
        if (entry.isExpression) {
          if (modelType === "reduce") {
            output = reduceSeries(evaluated.get(entry.dependencies[0]!) ?? [], entry.model);
          } else if (modelType === "threshold") {
            output = thresholdSeries(evaluated.get(entry.dependencies[0]!) ?? [], entry.model, wasAlerting);
          } else if (modelType === "math") {
            output = mathSeries(entry.math!, entry.dependencies, evaluated);
          } else if (modelType === "resample") {
            if (!entry.evaluationRange) {
              throw new TypeError(`Resample expression ${entry.refId} requires a relative time range`);
            }
            const scheduledAt = Date.parse(context.scheduledAt);
            if (!Number.isSafeInteger(scheduledAt)) {
              throw new TypeError("Resample expression has an invalid evaluation time");
            }
            output = resampleSeries(evaluated.get(entry.dependencies[0]!) ?? [], entry.model, scheduledAt, entry.evaluationRange);
          } else if (modelType === "classic_conditions") {
            output = classicConditionsSeries(evaluated, entry.model);
          } else if (modelType === "sql") {
            const query = entry.model.expression;
            if (typeof query !== "string") {
              throw new TypeError(`SQL expression ${entry.refId} requires a query string`);
            }
            const result = await evaluateAlertingSql(query, evaluatedFrames, context.signal, this.sqlLimits);
            output = result.series;
            warnings.push(...result.warnings);
          } else {
            throw new TypeError(`Alert expression ${entry.refId} has an unsupported operation`);
          }
        } else {
          const result = await this.evaluateDataSourceQuery(entry, context, organizationId);
          output = result.series;
          evaluatedFrames.set(entry.refId, result.frames);
        }
        evaluated.set(entry.refId, output);
        pending.delete(entry);
      };
      let nextIndex = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const index = nextIndex;
          nextIndex += 1;
          const entry = ready[index];
          if (!entry) {
            return;
          }
          await evaluateEntry(entry);
        }
      };
      const workerCount = Math.min(ready.length, maximumConcurrentExpressionQueries);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }
    const sourceSeries = evaluated.get(source.refId) ?? [];
    if (sourceSeries.length === 0) {
      return {
        instances: [{ labels: {}, state: "NoData" }],
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    const instances = new Map<string, AlertInstanceEvaluation>();
    const seen = new Set<string>();
    const hasStaticLabels = Object.keys(staticLabels).length > 0;
    for (const item of sourceSeries) {
      const labels = { ...item.labels, ...staticLabels };
      const key = labelsKey(labels);
      if (seen.has(key)) {
        throw new TypeError(`Alert expression ${source.refId} produced duplicate label sets`);
      }
      seen.add(key);
      const value = lastValue(item);
      // Rule labels affect instance identity, but expression values match the original query labels.
      instances.set(hasStaticLabels ? labelsKey(item.labels) : key, {
        labels,
        state: value === null || !Number.isFinite(value) ? "NoData" : value > 0 ? "Alerting" : "Normal",
      });
    }
    for (const { refId } of entries) {
      addExpressionValues(instances, refId, evaluated.get(refId) ?? []);
    }
    return { instances: [...instances.values()], ...(warnings.length > 0 ? { warnings } : {}) };
  }

  private async evaluateDataSourceQuery(
    entry: ExpressionEntry,
    context: AlertRuleEvaluationContext,
    organizationId: number,
  ): Promise<{ series: EvaluationSeries[]; frames: DataFrame[] }> {
    context.signal.throwIfAborted();
    const dataSourceUid = entry.dataSourceUid;
    if (!dataSourceUid) {
      throw new TypeError(`Query expression ${entry.refId} requires a data source UID`);
    }
    const dataSourceModel = asRecord(entry.model.datasource);
    const dataSourceType = typeof dataSourceModel?.type === "string" ? dataSourceModel.type : undefined;
    const dataSource = this.options.dataSources.getByUidAndType(dataSourceUid, organizationId, dataSourceType);
    if (!dataSource) {
      throw new TypeError(`Data source ${dataSourceUid} was not found in organization ${organizationId}`);
    }
    const executor = this.options.queryRegistry.get(dataSource.type);
    if (!executor) {
      throw new TypeError(`Query executor for data-source type ${dataSource.type} was not found`);
    }
    const fromOffset = Number(entry.from);
    const toOffset = Number(entry.to);
    const scheduledAt = Date.parse(context.scheduledAt);
    if (!Number.isFinite(scheduledAt) || !Number.isSafeInteger(fromOffset) || !Number.isSafeInteger(toOffset)) {
      throw new TypeError(`Query expression ${entry.refId} has an invalid evaluation time range`);
    }
    const from = scheduledAt - fromOffset;
    const to = scheduledAt - toOffset;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
      throw new TypeError(`Query expression ${entry.refId} has an invalid evaluation time range`);
    }
    const modelInterval = entry.model.intervalMs;
    const modelMaxDataPoints = entry.model.maxDataPoints;
    const query: DataSourceQuery = {
      refId: entry.refId,
      queryType: entry.queryType,
      maxDataPoints: typeof modelMaxDataPoints === "number" && Number.isSafeInteger(modelMaxDataPoints) && modelMaxDataPoints > 0
        ? modelMaxDataPoints
        : this.maxDataPoints,
      intervalMs: typeof modelInterval === "number" && Number.isSafeInteger(modelInterval) && modelInterval > 0
        ? modelInterval
        : this.intervalMs,
      from,
      to,
      model: entry.model,
      dataSourceType: dataSource.type,
    };
    let secureJsonData: Record<string, string> = {};
    try {
      secureJsonData = this.options.dataSources.decryptedSecureJsonData(dataSource.uid, dataSource.organizationId, dataSource.type);
      context.signal.throwIfAborted();
      const result = await executor.execute({ dataSource, query, secureJsonData, signal: context.signal });
      context.signal.throwIfAborted();
      if (!result || !Array.isArray(result.frames)) {
        throw new TypeError("A query executor must return a frames array");
      }
      if (result.error) {
        throw new Error(result.error);
      }
      const frames = result.frames.filter(isAlertInput);
      return { series: dataFramesToSeries(frames), frames };
    } catch (error) {
      if (context.signal.aborted) {
        context.signal.throwIfAborted();
      }
      const message = error instanceof Error ? error.message : "Data-source query failed";
      throw new Error(redactSecrets(message, secureJsonData));
    }
  }
}
