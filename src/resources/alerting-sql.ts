import type { DataFrame } from "../datasources/query.js";
import { runInSqlProcess } from "./alerting-sql-process.js";

export interface AlertSqlSeries {
  labels: Record<string, string>;
  values: Array<number | null>;
}

export interface AlertSqlLimits {
  maxInputCells: number;
  maxOutputCells: number;
  maxQueryLength: number;
  timeoutMs: number;
}

interface SqlColumn {
  name: string;
  type: "number" | "string" | "time" | "boolean" | "json" | "any";
}

interface SqlTable {
  name: string;
  columns: SqlColumn[];
  rows: unknown[][];
}

interface FrameSqlTable {
  columns: SqlColumn[];
  rows: unknown[][];
}

interface SqlWorkerResult {
  columns?: Array<{ name: string; type: string | null }>;
  rows?: unknown[][];
  truncated?: boolean;
  error?: string;
}

interface SqlWord {
  value: string;
  start: number;
  end: number;
}

function skipSqlNonCode(source: string, start: number): number | undefined {
  const character = source[start];
  if (character === "'" || character === "\"" || character === "`") {
    for (let index = start + 1; index < source.length; index += 1) {
      if (source[index] === "\\") {
        index += 1;
      } else if (source[index] === character) {
        if (source[index + 1] === character) {
          index += 1;
        } else {
          return index + 1;
        }
      }
    }
    return source.length;
  }
  if (source.startsWith("--", start) || character === "#") {
    const newline = source.indexOf("\n", start + (character === "#" ? 1 : 2));
    return newline < 0 ? source.length : newline + 1;
  }
  if (source.startsWith("/*", start)) {
    const end = source.indexOf("*/", start + 2);
    return end < 0 ? source.length : end + 2;
  }
  return undefined;
}

function skipSqlTrivia(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    if (/\s/.test(source[index]!)) {
      index += 1;
      continue;
    }
    const skipped = skipSqlNonCode(source, index);
    if (skipped === undefined || source[index] === "'" || source[index] === "\"" || source[index] === "`") {
      return index;
    }
    index = skipped;
  }
  return index;
}

function isSqlWordCharacter(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z0-9_$]/.test(character);
}

function findSqlClosingParenthesis(source: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const skipped = skipSqlNonCode(source, index);
    if (skipped !== undefined) {
      index = skipped - 1;
      continue;
    }
    if (source[index] === "(") {
      depth += 1;
    } else if (source[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function sqlWordsAtTopLevel(source: string): SqlWord[] {
  const words: SqlWord[] = [];
  let depth = 0;
  for (let index = 0; index < source.length;) {
    const skipped = skipSqlNonCode(source, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    const character = source[index]!;
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === ")") {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(character)) {
      const start = index;
      index += 1;
      while (isSqlWordCharacter(source[index])) index += 1;
      words.push({ value: source.slice(start, index).toLowerCase(), start, end: index });
      continue;
    }
    index += 1;
  }
  return words;
}

function splitSqlExpressions(source: string): string[] {
  const expressions: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const skipped = skipSqlNonCode(source, index);
    if (skipped !== undefined) {
      index = skipped - 1;
      continue;
    }
    if (source[index] === "(") depth += 1;
    else if (source[index] === ")") depth = Math.max(0, depth - 1);
    else if (source[index] === "," && depth === 0) {
      expressions.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  expressions.push(source.slice(start).trim());
  return expressions;
}

function rewriteMySqlGroupConcatBody(body: string): string {
  const words = sqlWordsAtTopLevel(body);
  const firstWord = words[0];
  const startsWithDistinct = firstWord?.value === "distinct" && firstWord.start === skipSqlTrivia(body, 0);
  const expressionStart = startsWithDistinct ? firstWord.end : 0;
  const relevantWords = words.filter((word) => word.start >= expressionStart);
  const separatorIndex = relevantWords.findIndex((word) => word.value === "separator");
  const orderIndex = relevantWords.findIndex((word, index) => word.value === "order" && relevantWords[index + 1]?.value === "by");
  const separator = separatorIndex >= 0 ? relevantWords[separatorIndex] : undefined;
  const order = orderIndex >= 0 ? relevantWords[orderIndex] : undefined;
  const expressionEnd = Math.min(order?.start ?? body.length, separator?.start ?? body.length);
  const expressions = splitSqlExpressions(body.slice(expressionStart, expressionEnd));
  if (expressions.length === 0 || expressions.some((expression) => expression.length === 0)) {
    return `group_concat(${body})`;
  }
  const expression = expressions.length === 1 ? expressions[0]! : `CONCAT(${expressions.join(", ")})`;
  const orderBy = order
    ? body.slice(relevantWords[orderIndex + 1]!.end, separator?.start ?? body.length).trim()
    : "";
  const separatorExpression = separator ? body.slice(separator.end).trim() : "";
  if (order && !orderBy) throw new TypeError("GROUP_CONCAT ORDER BY requires an expression");
  if (separator && !separatorExpression) throw new TypeError("GROUP_CONCAT SEPARATOR requires an expression");
  const distinct = startsWithDistinct ? "DISTINCT " : "";
  const ordering = orderBy ? ` ORDER BY ${orderBy}` : "";

  if (startsWithDistinct && separatorExpression) {
    return `_grafana_mysql_group_concat(DISTINCT json_array(${expression}, ${separatorExpression})${ordering})`;
  }
  return `group_concat(${distinct}${expression}${separatorExpression ? `, ${separatorExpression}` : ""}${ordering})`;
}

function normalizeMySqlGroupConcat(query: string): string {
  let output = "";
  let copiedUntil = 0;
  for (let index = 0; index < query.length;) {
    const skipped = skipSqlNonCode(query, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (!/[A-Za-z_]/.test(query[index]!)) {
      index += 1;
      continue;
    }
    const nameStart = index;
    index += 1;
    while (isSqlWordCharacter(query[index])) index += 1;
    if (query.slice(nameStart, index).toLowerCase() !== "group_concat") continue;
    const openIndex = skipSqlTrivia(query, index);
    if (query[openIndex] !== "(") continue;
    const closeIndex = findSqlClosingParenthesis(query, openIndex);
    if (closeIndex < 0) continue;
    const body = query.slice(openIndex + 1, closeIndex);
    output += query.slice(copiedUntil, nameStart) + rewriteMySqlGroupConcatBody(body);
    copiedUntil = closeIndex + 1;
    index = copiedUntil;
  }
  return copiedUntil === 0 ? query : output + query.slice(copiedUntil);
}

function rewriteMySqlPositionBody(body: string): string {
  const inWord = sqlWordsAtTopLevel(body).find((word) => word.value === "in");
  if (!inWord) return `position(${body})`;
  const needle = body.slice(0, inWord.start).trim();
  const haystack = body.slice(inWord.end).trim();
  if (!needle || !haystack) throw new TypeError("POSITION requires a substring and a source string");
  return `locate(${needle}, ${haystack})`;
}

function normalizeMySqlPosition(query: string): string {
  let output = "";
  let copiedUntil = 0;
  for (let index = 0; index < query.length;) {
    const skipped = skipSqlNonCode(query, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (!/[A-Za-z_]/.test(query[index]!)) {
      index += 1;
      continue;
    }
    const nameStart = index;
    index += 1;
    while (isSqlWordCharacter(query[index])) index += 1;
    if (query.slice(nameStart, index).toLowerCase() !== "position") continue;
    const openIndex = skipSqlTrivia(query, index);
    if (query[openIndex] !== "(") continue;
    const closeIndex = findSqlClosingParenthesis(query, openIndex);
    if (closeIndex < 0) continue;
    const body = query.slice(openIndex + 1, closeIndex);
    output += query.slice(copiedUntil, nameStart) + rewriteMySqlPositionBody(body);
    copiedUntil = closeIndex + 1;
    index = copiedUntil;
  }
  return copiedUntil === 0 ? query : output + query.slice(copiedUntil);
}

const mysqlRandConstantKeywords = new Set([
  "and", "as", "between", "binary", "bit", "bool", "boolean", "case", "char", "date", "datetime", "day", "day_hour",
  "day_microsecond", "day_minute", "day_second", "decimal", "div", "double", "else", "end", "escape", "exists", "false",
  "float", "glob", "hour", "hour_microsecond", "hour_minute", "hour_second", "in", "int", "integer", "interval", "is", "json",
  "like", "match", "microsecond", "minute", "minute_microsecond", "minute_second", "month", "nchar", "not", "null", "or",
  "real", "regexp", "rlike", "second", "second_microsecond", "signed", "then", "time", "timestamp", "true", "unsigned",
  "week", "when", "year", "year_month", "current_date", "current_time", "current_timestamp",
]);

const mysqlRandNonConstantFunctions = new Set(["_grafana_mysql_rand", "rand", "random", "randomblob", "sysdate", "uuid", "uuid_short"]);

function isMySqlConstantRandSeed(expression: string): boolean {
  for (let index = 0; index < expression.length;) {
    const character = expression[index]!;
    if (character === "`") return false;
    const skipped = skipSqlNonCode(expression, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (character === "@" || character === "?" || character === ":" || character === "$") return false;
    const numeric = /^(?:0[xX][0-9A-Fa-f]+|0[bB][01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(expression.slice(index));
    if (numeric) {
      index += numeric[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(character)) {
      const start = index;
      index += 1;
      while (isSqlWordCharacter(expression[index])) index += 1;
      const word = expression.slice(start, index).toLowerCase();
      const next = skipSqlTrivia(expression, index);
      if (expression[next] === "'" && (word === "b" || word === "n" || word === "x")) continue;
      if (expression[next] === "(" && mysqlRandNonConstantFunctions.has(word)) return false;
      if (expression[next] === "(" || mysqlRandConstantKeywords.has(word)) continue;
      return false;
    }
    index += 1;
  }
  return true;
}

function normalizeMySqlRand(query: string, callSiteState = { next: 0 }): string {
  let output = "";
  let copiedUntil = 0;
  for (let index = 0; index < query.length;) {
    const skipped = skipSqlNonCode(query, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (!/[A-Za-z_]/.test(query[index]!)) {
      index += 1;
      continue;
    }
    const nameStart = index;
    index += 1;
    while (isSqlWordCharacter(query[index])) index += 1;
    if (query.slice(nameStart, index).toLowerCase() !== "rand") continue;
    const openIndex = skipSqlTrivia(query, index);
    if (query[openIndex] !== "(") continue;
    const closeIndex = findSqlClosingParenthesis(query, openIndex);
    if (closeIndex < 0) continue;
    const body = query.slice(openIndex + 1, closeIndex);
    if (body.trim().length === 0) {
      index = closeIndex + 1;
      continue;
    }
    const expressions = splitSqlExpressions(body);
    if (expressions.length !== 1 || expressions[0]!.length === 0) throw new TypeError("RAND accepts at most one seed argument");
    const seedExpression = normalizeMySqlRand(expressions[0]!, callSiteState);
    const constant = isMySqlConstantRandSeed(seedExpression);
    const callSite = callSiteState.next;
    callSiteState.next += 1;
    output += query.slice(copiedUntil, nameStart) + `_grafana_mysql_rand(${seedExpression}, ${callSite}, ${constant ? 1 : 0})`;
    copiedUntil = closeIndex + 1;
    index = copiedUntil;
  }
  return copiedUntil === 0 ? query : output + query.slice(copiedUntil);
}

function sqlStringLiteral(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

const mysqlDateUnits = new Set([
  "MICROSECOND", "SECOND", "MINUTE", "HOUR", "DAY", "WEEK", "MONTH", "QUARTER", "YEAR",
  "SECOND_MICROSECOND", "MINUTE_MICROSECOND", "MINUTE_SECOND", "HOUR_MICROSECOND", "HOUR_SECOND",
  "HOUR_MINUTE", "DAY_MICROSECOND", "DAY_SECOND", "DAY_MINUTE", "DAY_HOUR", "YEAR_MONTH",
]);

const mysqlRewrittenDateFunctions = new Set(["adddate", "date_add", "date_sub", "extract", "get_format", "subdate", "timestampadd", "timestampdiff"]);

// Arguments are normalized only once the call is known to be rewritten. The caller scans the body of every other call
// itself, so normalizing it here too would double the work at each nesting level.
function rewriteMySqlDateFunction(name: string, body: string): string | undefined {
  if (name === "extract") {
    const fromWord = sqlWordsAtTopLevel(body).find((word) => word.value === "from");
    if (!fromWord) return undefined;
    const unit = body.slice(0, fromWord.start).trim().toUpperCase();
    const expression = body.slice(fromWord.end).trim();
    if (!mysqlDateUnits.has(unit) || !expression) return undefined;
    return `_grafana_extract(${sqlStringLiteral(unit)}, ${normalizeMySqlDateSyntax(expression)})`;
  }
  const expressions = splitSqlExpressions(body);
  if ((name === "timestampadd" || name === "timestampdiff") && expressions.length === 3) {
    const normalizedExpressions = expressions.map(normalizeMySqlDateSyntax);
    const unitExpression = normalizedExpressions[0]!;
    const unit = /^[A-Za-z][A-Za-z0-9_]*$/.test(unitExpression) ? sqlStringLiteral(unitExpression.toUpperCase()) : unitExpression;
    return `${name}(${unit}, ${normalizedExpressions.slice(1).join(", ")})`;
  }
  if (name === "get_format" && expressions.length === 2) {
    const [typeExpression, styleExpression] = expressions.map(normalizeMySqlDateSyntax) as [string, string];
    const type = /^[A-Za-z][A-Za-z0-9_]*$/.test(typeExpression) ? sqlStringLiteral(typeExpression.toUpperCase()) : typeExpression;
    return `get_format(${type}, ${styleExpression})`;
  }
  if (["date_add", "date_sub", "adddate", "subdate"].includes(name) && expressions.length === 2) {
    const [first, second] = expressions as [string, string];
    const sign = name === "date_sub" || name === "subdate" ? -1 : 1;
    const words = sqlWordsAtTopLevel(second);
    const intervalWord = words.find((word) => word.value === "interval" && word.start === skipSqlTrivia(second, 0));
    if (intervalWord) {
      const unitWord = words.at(-1);
      const unit = unitWord?.value.toUpperCase();
      if (!unitWord || !unit || !mysqlDateUnits.has(unit)) return undefined;
      const intervalExpression = second.slice(intervalWord.end, unitWord.start).trim();
      if (!intervalExpression) return undefined;
      return `_grafana_date_add(${normalizeMySqlDateSyntax(first)}, ${normalizeMySqlDateSyntax(intervalExpression)}, ${sqlStringLiteral(unit)}, ${sign})`;
    }
    if (name === "adddate" || name === "subdate") {
      return `_grafana_date_add_days(${normalizeMySqlDateSyntax(first)}, ${normalizeMySqlDateSyntax(second)}, ${sign})`;
    }
  }
  return undefined;
}

const mysqlConvertTypePattern = /^(?:BINARY(?:\(\s*\d+\s*\))?|CHAR(?:\(\s*\d+\s*\))?(?:\s+(?:CHARACTER SET\s+[A-Za-z][A-Za-z0-9_]*|ASCII|UNICODE))?|NCHAR(?:\(\s*\d+\s*\))?|DATE|DATETIME(?:\(\s*\d+\s*\))?|DECIMAL(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?|DOUBLE|FLOAT(?:\(\s*\d+\s*\))?|JSON|REAL|SIGNED(?:\s+INTEGER)?|TIME(?:\(\s*\d+\s*\))?|UNSIGNED(?:\s+INTEGER)?|YEAR)$/i;

function rewriteMySqlConvertBody(body: string): string | undefined {
  const usingWord = sqlWordsAtTopLevel(body).find((word) => word.value === "using");
  if (usingWord) {
    const expression = body.slice(0, usingWord.start).trim();
    const charset = body.slice(usingWord.end).trim();
    if (!expression || !/^[A-Za-z][A-Za-z0-9_]*$/.test(charset)) return undefined;
    return `_grafana_convert_charset(${normalizeMySqlConvertSyntax(expression)}, ${sqlStringLiteral(charset)})`;
  }

  const expressions = splitSqlExpressions(body);
  if (expressions.length !== 2) return undefined;
  const expression = expressions[0]!;
  const type = expressions[1]!.trim().replace(/\s+/g, " ");
  if (!expression || !mysqlConvertTypePattern.test(type)) return undefined;
  return `_grafana_convert_type(${normalizeMySqlConvertSyntax(expression)}, ${sqlStringLiteral(type)})`;
}

function normalizeMySqlConvertSyntax(query: string): string {
  let output = "";
  let copiedUntil = 0;
  for (let index = 0; index < query.length;) {
    const skipped = skipSqlNonCode(query, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (!/[A-Za-z_]/.test(query[index]!)) {
      index += 1;
      continue;
    }
    const nameStart = index;
    index += 1;
    while (isSqlWordCharacter(query[index])) index += 1;
    if (query.slice(nameStart, index).toLowerCase() !== "convert") continue;
    const openIndex = skipSqlTrivia(query, index);
    if (query[openIndex] !== "(") continue;
    const closeIndex = findSqlClosingParenthesis(query, openIndex);
    if (closeIndex < 0) continue;
    const replacement = rewriteMySqlConvertBody(query.slice(openIndex + 1, closeIndex));
    if (replacement === undefined) continue;
    output += query.slice(copiedUntil, nameStart) + replacement;
    copiedUntil = closeIndex + 1;
    index = copiedUntil;
  }
  return copiedUntil === 0 ? query : output + query.slice(copiedUntil);
}

function rewriteMySqlCastBody(body: string): string | undefined {
  const asWord = sqlWordsAtTopLevel(body).find((word) => word.value === "as");
  if (!asWord) return undefined;
  const expression = body.slice(0, asWord.start).trim();
  const type = body.slice(asWord.end).trim().replace(/\s+/g, " ");
  if (!expression || !mysqlConvertTypePattern.test(type)) return undefined;
  const normalizedExpression = normalizeMySqlCastSyntax(normalizeMySqlConvertSyntax(expression));
  return `_grafana_convert_type(${normalizedExpression}, ${sqlStringLiteral(type)})`;
}

function normalizeMySqlCastSyntax(query: string): string {
  let output = "";
  let copiedUntil = 0;
  for (let index = 0; index < query.length;) {
    const skipped = skipSqlNonCode(query, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (!/[A-Za-z_]/.test(query[index]!)) {
      index += 1;
      continue;
    }
    const nameStart = index;
    index += 1;
    while (isSqlWordCharacter(query[index])) index += 1;
    if (query.slice(nameStart, index).toLowerCase() !== "cast") continue;
    const openIndex = skipSqlTrivia(query, index);
    if (query[openIndex] !== "(") continue;
    const closeIndex = findSqlClosingParenthesis(query, openIndex);
    if (closeIndex < 0) continue;
    const replacement = rewriteMySqlCastBody(query.slice(openIndex + 1, closeIndex));
    if (replacement === undefined) continue;
    output += query.slice(copiedUntil, nameStart) + replacement;
    copiedUntil = closeIndex + 1;
    index = copiedUntil;
  }
  return copiedUntil === 0 ? query : output + query.slice(copiedUntil);
}

interface SqlToken {
  text: string;
  value: string;
  type: "word" | "number" | "quoted" | "symbol";
  start: number;
  end: number;
  depth: number;
  matchingIndex?: number;
}

function sqlTokens(source: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const parentheses: number[] = [];
  for (let index = 0; index < source.length;) {
    const skipped = skipSqlNonCode(source, index);
    if (skipped !== undefined) {
      if (["'", "\"", "`"].includes(source[index]!)) {
        tokens.push({ text: source.slice(index, skipped), value: source.slice(index, skipped), type: "quoted", start: index, end: skipped, depth: parentheses.length });
      }
      index = skipped;
      continue;
    }
    const character = source[index]!;
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(character)) {
      const start = index++;
      while (isSqlWordCharacter(source[index])) index += 1;
      const text = source.slice(start, index);
      tokens.push({ text, value: text.toLowerCase(), type: "word", start, end: index, depth: parentheses.length });
      continue;
    }
    if (/[0-9]/.test(character)) {
      const start = index++;
      while (/[0-9.eE+-]/.test(source[index] ?? "") && source[index] !== undefined) {
        if ((source[index] === "+" || source[index] === "-") && !/[eE]/.test(source[index - 1] ?? "")) break;
        index += 1;
      }
      const text = source.slice(start, index);
      tokens.push({ text, value: text.toLowerCase(), type: "number", start, end: index, depth: parentheses.length });
      continue;
    }
    if (character === "(") {
      const tokenIndex = tokens.length;
      tokens.push({ text: character, value: character, type: "symbol", start: index, end: index + 1, depth: parentheses.length });
      parentheses.push(tokenIndex);
      index += 1;
      continue;
    }
    if (character === ")") {
      const openingIndex = parentheses.pop();
      const tokenIndex = tokens.length;
      tokens.push({ text: character, value: character, type: "symbol", start: index, end: index + 1, depth: parentheses.length });
      if (openingIndex !== undefined) {
        tokens[openingIndex]!.matchingIndex = tokenIndex;
        tokens[tokenIndex]!.matchingIndex = openingIndex;
      }
      index += 1;
      continue;
    }
    const pair = source.slice(index, index + 2);
    const text = ["<=", ">=", "!=", "<>", "||", "&&", "::"].includes(pair) ? pair : character;
    tokens.push({ text, value: text.toLowerCase(), type: "symbol", start: index, end: index + text.length, depth: parentheses.length });
    index += text.length;
  }
  return tokens;
}

interface JsonTableColumnBinding {
  name: string;
  tableAlias: string;
  referenceAlias: string;
  expression: string;
  scopeKey: string;
}

interface JsonTableColumnOptions {
  onEmpty: "NULL" | "ERROR" | "DEFAULT";
  emptyDefault: string;
  onError: "NULL" | "ERROR" | "DEFAULT";
  errorDefault: string;
}

function sqlIdentifierValue(token: SqlToken | undefined): string | undefined {
  if (!token) return undefined;
  if (token.type === "word") return token.text;
  if (token.type !== "quoted") return undefined;
  if (token.text.startsWith("`")) return token.text.slice(1, -1).replaceAll("``", "`");
  if (token.text.startsWith('"')) {
    try {
      return JSON.parse(token.text) as string;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

interface SqlSelectScope {
  key: string;
  depth: number;
  tokenIndex: number;
  parentKey?: string;
}

interface SqlSelectScopeInfo {
  keyBySelectToken: Map<number, string>;
  keyByToken: Map<number, string>;
  scopesByKey: Map<string, SqlSelectScope>;
}

function sqlSelectScopeInfo(tokens: SqlToken[]): SqlSelectScopeInfo {
  const keyBySelectToken = new Map<number, string>();
  const keyByToken = new Map<number, string>();
  const scopesByKey = new Map<string, SqlSelectScope>();
  const activeScopesByDepth = new Map<number, string>();
  const ordinalByDepth = new Map<number, number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    for (const depth of activeScopesByDepth.keys()) {
      if (depth > token.depth) activeScopesByDepth.delete(depth);
    }
    if (token.value === "select") {
      const ordinal = ordinalByDepth.get(token.depth) ?? 0;
      ordinalByDepth.set(token.depth, ordinal + 1);
      const key = `${token.depth}:${ordinal}`;
      let parent: SqlSelectScope | undefined;
      for (const [depth, candidateKey] of activeScopesByDepth) {
        const candidate = scopesByKey.get(candidateKey)!;
        if (depth < token.depth && (!parent || depth > parent.depth)) parent = candidate;
      }
      keyBySelectToken.set(index, key);
      scopesByKey.set(key, { key, depth: token.depth, tokenIndex: index, ...(parent ? { parentKey: parent.key } : {}) });
      activeScopesByDepth.set(token.depth, key);
    }
    let currentScopeDepth = -1;
    let currentScopeKey: string | undefined;
    for (const [depth, key] of activeScopesByDepth) {
      if (depth <= token.depth && depth > currentScopeDepth) {
        currentScopeDepth = depth;
        currentScopeKey = key;
      }
    }
    if (currentScopeKey) keyByToken.set(index, currentScopeKey);
  }
  return { keyBySelectToken, keyByToken, scopesByKey };
}

function sqlSelectScopeKeyAtToken(tokens: SqlToken[], tokenIndex: number, scopes: SqlSelectScopeInfo): string | undefined {
  return tokens[tokenIndex] ? scopes.keyByToken.get(tokenIndex) : undefined;
}

function inferredCteColumnNames(tokens: SqlToken[], start: number, end: number): Set<string> | undefined {
  const selectIndex = tokens.findIndex((token, index) => index >= start && index < end && token.value === "select");
  if (selectIndex < 0) return undefined;
  const depth = tokens[selectIndex]!.depth;
  const fromIndex = tokens.findIndex((token, index) => index > selectIndex && index < end && token.depth === depth && token.value === "from");
  const projectionEnd = fromIndex < 0 ? end : fromIndex;
  let projectionStart = selectIndex + 1;
  if (tokens[projectionStart]?.value === "distinct" || tokens[projectionStart]?.value === "all") projectionStart += 1;
  const columns = new Set<string>();
  let itemStart = projectionStart;
  for (let itemEnd = projectionStart; itemEnd <= projectionEnd; itemEnd += 1) {
    const atBoundary = itemEnd === projectionEnd || (tokens[itemEnd]?.depth === depth && tokens[itemEnd]?.value === ",");
    if (!atBoundary) continue;
    const itemTokens = tokens.slice(itemStart, itemEnd);
    if (itemTokens.length === 0) return undefined;
    const aliasIndex = itemTokens.findIndex((token) => token.depth === depth && token.value === "as");
    const alias = aliasIndex >= 0 ? sqlIdentifierValue(itemTokens[aliasIndex + 1]) : undefined;
    const direct = itemTokens.length === 1 ? sqlIdentifierValue(itemTokens[0])
      : itemTokens.length === 3 && itemTokens[1]?.value === "." ? sqlIdentifierValue(itemTokens[2])
        : undefined;
    const name = alias ?? direct;
    if (!name) return undefined;
    columns.add(name.toLowerCase());
    itemStart = itemEnd + 1;
  }
  return columns;
}

function sqlCteSchemas(tokens: SqlToken[]): Map<string, Set<string> | undefined> {
  const columnsByName = new Map<string, Set<string> | undefined>();
  const withIndex = tokens.findIndex((token) => token.depth === 0 && token.value === "with");
  if (withIndex < 0) return columnsByName;
  let cursor = withIndex + 1;
  if (tokens[cursor]?.value === "recursive") cursor += 1;
  while (cursor < tokens.length) {
    const name = sqlIdentifierValue(tokens[cursor]);
    if (!name) break;
    cursor += 1;
    let declaredColumns: Set<string> | undefined;
    if (tokens[cursor]?.value === "(") {
      const columnsClose = tokens[cursor]?.matchingIndex;
      if (columnsClose === undefined) break;
      const names = new Set<string>();
      for (let columnIndex = cursor + 1; columnIndex < columnsClose; columnIndex += 1) {
        if (tokens[columnIndex]?.value === ",") continue;
        const column = sqlIdentifierValue(tokens[columnIndex]);
        if (!column) {
          declaredColumns = undefined;
          break;
        }
        names.add(column.toLowerCase());
        declaredColumns = names;
      }
      cursor = columnsClose + 1;
    }
    if (tokens[cursor]?.value !== "as") break;
    cursor += 1;
    if (tokens[cursor]?.value === "not" && tokens[cursor + 1]?.value === "materialized") cursor += 2;
    else if (tokens[cursor]?.value === "materialized") cursor += 1;
    if (tokens[cursor]?.value !== "(") break;
    const bodyClose = tokens[cursor]?.matchingIndex;
    if (bodyClose === undefined) break;
    columnsByName.set(name.toLowerCase(), declaredColumns ?? inferredCteColumnNames(tokens, cursor + 1, bodyClose));
    cursor = bodyClose + 1;
    if (tokens[cursor]?.value !== ",") break;
    cursor += 1;
  }
  return columnsByName;
}

function quoteSqlIdentifier(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

function sqlStringLiteralValue(token: SqlToken): string | undefined {
  const quote = token.text[0];
  if (token.type !== "quoted" || (quote !== "'" && quote !== '"') || token.text.at(-1) !== quote) return undefined;
  let value = "";
  for (let index = 1; index < token.text.length - 1; index += 1) {
    const character = token.text[index]!;
    if (character === quote && token.text[index + 1] === quote) {
      value += quote;
      index += 1;
      continue;
    }
    if (character === "\\" && index + 1 < token.text.length - 1) {
      index += 1;
      const escaped = token.text[index]!;
      value += ({ "0": "\0", b: "\b", n: "\n", r: "\r", t: "\t", Z: "\x1a", "\\": "\\", "'": "'", '"': '"' } as Record<string, string>)[escaped] ?? escaped;
      continue;
    }
    value += character;
  }
  return value;
}

function normalizeJsonTableEnumSetType(sourceType: string, kind: "ENUM" | "SET"): string {
  const tokens = sqlTokens(sourceType);
  const opening = tokens[1];
  const closing = opening?.matchingIndex;
  if (tokens[0]?.value !== kind.toLowerCase() || opening?.value !== "(" || closing !== tokens.length - 1) {
    throw new TypeError(`JSON_TABLE does not support column type ${sourceType}`);
  }
  const values: string[] = [];
  let cursor = 2;
  while (cursor < closing) {
    const value = sqlStringLiteralValue(tokens[cursor]!);
    if (value === undefined || kind === "SET" && value.includes(",")) {
      throw new TypeError(`JSON_TABLE does not support column type ${sourceType}`);
    }
    values.push(value);
    cursor += 1;
    if (cursor < closing) {
      if (tokens[cursor]?.value !== ",") throw new TypeError(`JSON_TABLE does not support column type ${sourceType}`);
      cursor += 1;
    }
  }
  if (values.length === 0 || values.length > (kind === "ENUM" ? 65_535 : 64) || new Set(values.map((value) => value.toLowerCase())).size !== values.length) {
    throw new TypeError(`JSON_TABLE does not support column type ${sourceType}`);
  }
  return kind + ":" + Buffer.from(JSON.stringify(values), "utf8").toString("base64");
}

function normalizeJsonTableColumnType(sourceType: string): string {
  const type = sourceType.trim().replace(/\s+/g, " ").toUpperCase();
  const bit = /^BIT(?:\(\s*(\d+)\s*\))?$/.exec(type);
  if (bit) {
    const width = bit[1] === undefined ? 1 : Number(bit[1]);
    if (width < 1 || width > 64) throw new TypeError("JSON_TABLE BIT width must be between 1 and 64");
    return `BIT(${width})`;
  }
  const enumSet = /^\s*(ENUM|SET)\s*\(/i.exec(sourceType);
  if (enumSet) return normalizeJsonTableEnumSetType(sourceType.trim(), enumSet[1]!.toUpperCase() as "ENUM" | "SET");

  const integer = /^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|BOOL|BOOLEAN)(?:\s*\(\s*\d+\s*\))?(?:\s+(UNSIGNED|SIGNED))?$/.exec(type);
  if (integer) return integer[2] === "UNSIGNED" ? "UNSIGNED" : "SIGNED";

  const decimal = /^(?:DECIMAL|NUMERIC)(?:\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\))?(?:\s+UNSIGNED)?$/.exec(type);
  if (decimal) return decimal[1] === undefined ? "DECIMAL" : `DECIMAL(${decimal[1]}${decimal[2] === undefined ? "" : `, ${decimal[2]}`})`;

  const floating = /^(FLOAT|DOUBLE|REAL)(?:\s+PRECISION)?(?:\(\s*(\d+)\s*\))?$/.exec(type);
  if (floating) return floating[1] === "DOUBLE" ? "DOUBLE" : floating[1] === "REAL" ? "REAL" : floating[2] === undefined ? "FLOAT" : `FLOAT(${floating[2]})`;

  const character = /^(N?CHAR|N?VARCHAR|CHARACTER(?: VARYING)?)(?:\(\s*(\d+)\s*\))?(?:\s+CHARACTER SET\s+([A-Z][A-Z0-9_]*))?$/.exec(type);
  if (character) {
    const kind = character[1]!.startsWith("N") ? "NCHAR" : "CHAR";
    const length = character[2] === undefined ? "" : `(${character[2]})`;
    const charset = character[3] === undefined ? "" : ` CHARACTER SET ${character[3]}`;
    return `${kind}${length}${charset}`;
  }
  if (/^(TINYTEXT|TEXT|MEDIUMTEXT|LONGTEXT)$/.test(type)) return "CHAR";

  const binary = /^(VARBINARY|BINARY)(?:\(\s*(\d+)\s*\))?$/.exec(type);
  if (binary) {
    if (binary[1] === "VARBINARY" && binary[2] === undefined) throw new TypeError("JSON_TABLE VARBINARY columns require a length");
    return `${binary[1]}(${binary[2] ?? (binary[1] === "BINARY" ? "1" : "")})`;
  }
  if (/^(TINYBLOB|BLOB|MEDIUMBLOB|LONGBLOB)$/.test(type)) return "VARBINARY";

  const dateTime = /^(DATETIME|TIMESTAMP)(?:\(\s*(\d+)\s*\))?$/.exec(type);
  if (dateTime) return dateTime[2] === undefined ? "DATETIME" : `DATETIME(${dateTime[2]})`;
  const time = /^TIME(?:\(\s*(\d+)\s*\))?$/.exec(type);
  if (time) return time[1] === undefined ? "TIME" : `TIME(${time[1]})`;
  if (type === "DATE" || type === "YEAR" || type === "JSON") return type;

  throw new TypeError(`JSON_TABLE does not support column type ${sourceType}`);
}

function parseJsonTableColumnOptions(definition: string, pathToken: SqlToken): { pathExpression: string; options: JsonTableColumnOptions } {
  const tokens = sqlTokens(definition).filter((token) => token.depth === 0);
  const clauses: Array<{ onIndex: number; kind: "empty" | "error"; endIndex: number; optionStart: number }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.value !== "on") continue;
    const following = tokens[index + 1];
    if (following?.value === "empty" || following?.value === "error") {
      const previous = tokens[index - 1];
      let optionStart: number | undefined;
      if (previous?.value === "null" || previous?.value === "error") {
        optionStart = previous.start;
      } else {
        for (let optionIndex = index - 1; optionIndex > 0; optionIndex -= 1) {
          if (tokens[optionIndex]?.value === "default") {
            optionStart = tokens[optionIndex]!.start;
            break;
          }
        }
      }
      if (optionStart === undefined || optionStart < pathToken.end) {
        throw new TypeError("JSON_TABLE ON EMPTY and ON ERROR require NULL, ERROR, or DEFAULT json_string");
      }
      clauses.push({ onIndex: index, kind: following.value, endIndex: index + 1, optionStart });
      index += 1;
    }
  }

  const options: JsonTableColumnOptions = { onEmpty: "NULL", emptyDefault: "NULL", onError: "NULL", errorDefault: "NULL" };
  const firstClause = clauses.reduce((earliest, clause) => !earliest || clause.optionStart < earliest.optionStart ? clause : earliest, undefined as typeof clauses[number] | undefined);
  const pathEnd = firstClause ? firstClause.optionStart : definition.length;
  const pathExpression = definition.slice(pathToken.end, pathEnd).trim();
  if (!pathExpression) throw new TypeError("JSON_TABLE PATH requires a JSON path expression");

  let previousEnd = pathEnd;
  const seenOptions = new Set<"empty" | "error">();
  for (let clauseIndex = 0; clauseIndex < clauses.length; clauseIndex += 1) {
    const clause = clauses[clauseIndex]!;
    const onToken = tokens[clause.onIndex]!;
    const optionText = definition.slice(clause.optionStart, onToken.start).trim();
    const optionTokens = sqlTokens(optionText).filter((token) => token.depth === 0);
    const mode = optionTokens[0]?.value;
    let action: "NULL" | "ERROR" | "DEFAULT";
    let defaultExpression = "NULL";
    if (mode === "null" && optionTokens.length === 1) {
      action = "NULL";
    } else if (mode === "error" && optionTokens.length === 1) {
      action = "ERROR";
    } else if (mode === "default" && optionTokens.length > 1) {
      action = "DEFAULT";
      defaultExpression = optionText.slice(optionTokens[0]!.end).trim();
    } else {
      throw new TypeError("JSON_TABLE ON EMPTY and ON ERROR require NULL, ERROR, or DEFAULT json_string");
    }
    const target = clause.kind === "empty" ? "onEmpty" : "onError";
    if (seenOptions.has(clause.kind)) throw new TypeError(`JSON_TABLE has more than one ON ${clause.kind.toUpperCase()} clause`);
    seenOptions.add(clause.kind);
    options[target] = action;
    if (clause.kind === "empty") options.emptyDefault = defaultExpression;
    else options.errorDefault = defaultExpression;
    if (tokens[clause.endIndex]!.end <= onToken.end) throw new TypeError("JSON_TABLE clauses are malformed");
    previousEnd = tokens[clause.endIndex]!.end;
  }
  const emptyClause = clauses.find((clause) => clause.kind === "empty");
  const errorClause = clauses.find((clause) => clause.kind === "error");
  if (emptyClause && errorClause && errorClause.onIndex < emptyClause.onIndex) throw new TypeError("JSON_TABLE requires ON EMPTY before ON ERROR");
  if (clauses.some((clause) => clause.optionStart < pathEnd) || (clauses.length > 0 && previousEnd < definition.length && definition.slice(previousEnd).trim())) {
    throw new TypeError("JSON_TABLE clauses are malformed");
  }
  return { pathExpression, options };
}

function parseJsonTableNestedDefinition(definition: string): { pathExpression: string; columns: string } {
  const tokens = sqlTokens(definition).filter((token) => token.depth === 0);
  let pathIndex = 1;
  if (tokens[pathIndex]?.value === "path") pathIndex += 1;
  const columnsTokenIndex = tokens.findIndex((token, index) => index > pathIndex && token.value === "columns");
  if (columnsTokenIndex < 0) throw new TypeError("JSON_TABLE NESTED PATH requires a COLUMNS clause");
  const pathExpression = definition.slice(tokens[pathIndex - 1]!.end, tokens[columnsTokenIndex]!.start).trim();
  if (!pathExpression) throw new TypeError("JSON_TABLE NESTED PATH requires a JSON path expression");
  const columnsToken = tokens[columnsTokenIndex]!;
  const openIndex = skipSqlTrivia(definition, columnsToken.end);
  if (definition[openIndex] !== "(") throw new TypeError("JSON_TABLE NESTED PATH COLUMNS requires parentheses");
  const closeIndex = findSqlClosingParenthesis(definition, openIndex);
  if (closeIndex < 0 || definition.slice(closeIndex + 1).trim()) throw new TypeError("JSON_TABLE NESTED PATH COLUMNS are malformed");
  return { pathExpression, columns: definition.slice(openIndex + 1, closeIndex) };
}

function parseJsonTableColumns(
  definitions: string,
  tableAlias: string,
  allocateNestedAlias: () => string,
  scopeKey: string,
  referenceAlias = tableAlias,
  requiredBranch?: number,
): { bindings: JsonTableColumnBinding[]; joins: string[]; sourceAliases: string[] } {
  const columns: JsonTableColumnBinding[] = [];
  const joins: string[] = [];
  const sourceAliases = [tableAlias];
  const names = new Set<string>();
  const definitionsList = splitSqlExpressions(definitions);
  const nestedDefinitions = definitionsList.map((definition) => {
    const firstToken = sqlTokens(definition)[0];
    return firstToken?.value === "nested" ? parseJsonTableNestedDefinition(definition) : undefined;
  });
  const nestedIndexes = nestedDefinitions.flatMap((definition, index) => definition ? [index] : []);
  const siblingAlias = nestedIndexes.length > 1 ? allocateNestedAlias() : undefined;
  if (siblingAlias) {
    const branchArgument = requiredBranch === undefined ? "NULL" : String(requiredBranch);
    const paths = nestedIndexes.map((index) => nestedDefinitions[index]!.pathExpression);
    joins.push(`LEFT JOIN json_each(_grafana_json_table_siblings(${quoteSqlIdentifier(tableAlias)}.value, ${quoteSqlIdentifier(tableAlias)}.type, ${branchArgument}, ${paths.join(", ")})) AS ${quoteSqlIdentifier(siblingAlias)} ON TRUE`);
    sourceAliases.push(siblingAlias);
  }

  let siblingIndex = 0;
  for (let definitionIndex = 0; definitionIndex < definitionsList.length; definitionIndex += 1) {
    const definition = definitionsList[definitionIndex]!;
    const tokens = sqlTokens(definition).filter((token) => token.depth === 0);
    const first = tokens[0];
    if (!first) throw new TypeError("JSON_TABLE COLUMNS cannot contain an empty definition");
    const nestedDefinition = nestedDefinitions[definitionIndex];
    if (nestedDefinition) {
      const branch = siblingAlias ? siblingIndex : undefined;
      const nestedAlias = siblingAlias ?? allocateNestedAlias();
      if (!siblingAlias) {
        const branchArgument = requiredBranch === undefined ? "NULL" : String(requiredBranch);
        joins.push(`LEFT JOIN json_each(_grafana_json_table_rows(${quoteSqlIdentifier(tableAlias)}.value, ${nestedDefinition.pathExpression}, ${quoteSqlIdentifier(tableAlias)}.type, ${branchArgument})) AS ${quoteSqlIdentifier(nestedAlias)} ON TRUE`);
      }
      const nested = parseJsonTableColumns(nestedDefinition.columns, nestedAlias, allocateNestedAlias, scopeKey, referenceAlias, branch);
      joins.push(...nested.joins);
      sourceAliases.push(...nested.sourceAliases);
      columns.push(...nested.bindings);
      siblingIndex += 1;
      continue;
    }

    const name = sqlIdentifierValue(first);
    if (!name) throw new TypeError("JSON_TABLE column names must be identifiers");
    const nameKey = name.toLowerCase();
    if (names.has(nameKey)) throw new TypeError(`JSON_TABLE has duplicate column ${name}`);
    names.add(nameKey);
    const branchArgument = requiredBranch === undefined ? "NULL" : String(requiredBranch);
    if (tokens[1]?.value === "for" && tokens[2]?.value === "ordinality" && tokens.length === 3) {
      const expression = requiredBranch === undefined
        ? `${quoteSqlIdentifier(tableAlias)}.key + 1`
        : `_grafana_json_table_ordinal(${quoteSqlIdentifier(tableAlias)}.value, ${quoteSqlIdentifier(tableAlias)}.type, ${branchArgument})`;
      columns.push({ name, tableAlias, referenceAlias, expression, scopeKey });
      continue;
    }

    const existsIndex = tokens.findIndex((token) => token.value === "exists");
    const pathIndex = tokens.findIndex((token, index) => index > 0 && token.value === "path");
    if (pathIndex < 0 || (existsIndex >= 0 && existsIndex + 1 !== pathIndex)) {
      throw new TypeError(`JSON_TABLE column ${name} requires PATH or EXISTS PATH`);
    }
    const pathToken = tokens[pathIndex]!;
    const hasOptionClause = tokens.some((token, index) => token.value === "on" && ["empty", "error"].includes(tokens[index + 1]?.value ?? ""));
    if (existsIndex >= 0 && hasOptionClause) throw new TypeError(`JSON_TABLE EXISTS PATH column ${name} does not support ON EMPTY or ON ERROR`);
    const typeText = definition.slice(first.end, (existsIndex >= 0 ? tokens[existsIndex]! : pathToken).start).trim();
    if (!typeText) throw new TypeError(`JSON_TABLE column ${name} requires a SQL type`);
    const mysqlType = normalizeJsonTableColumnType(typeText);
    const { pathExpression, options } = parseJsonTableColumnOptions(definition, pathToken);
    const sourceValue = `${quoteSqlIdentifier(tableAlias)}.value, ${quoteSqlIdentifier(tableAlias)}.type`;
    const optionArguments = `${sqlStringLiteral(options.onEmpty)}, ${options.emptyDefault}, ${sqlStringLiteral(options.onError)}, ${options.errorDefault}`;
    const expression = existsIndex >= 0
      ? `_grafana_json_table_exists(${sourceValue}, ${pathExpression}, ${sqlStringLiteral(options.onError)}, ${options.errorDefault}, ${branchArgument})`
      : `_grafana_json_table_value(${sourceValue}, ${pathExpression}, ${sqlStringLiteral(mysqlType)}, ${optionArguments}, ${branchArgument})`;
    columns.push({ name, tableAlias, referenceAlias, expression, scopeKey });
  }
  return { bindings: columns, joins, sourceAliases };
}

function replaceJsonTableColumnReferences(
  query: string,
  bindings: JsonTableColumnBinding[],
  sourceAliases: Array<{ alias: string; scopeKey: string }>,
  tables: readonly SqlTable[],
): string {
  const tokens = sqlTokens(query);
  const scopes = sqlSelectScopeInfo(tokens);
  const bindingsByScope = new Map<string, JsonTableColumnBinding[]>();
  for (const binding of bindings) {
    const scopeBindings = bindingsByScope.get(binding.scopeKey) ?? [];
    scopeBindings.push(binding);
    bindingsByScope.set(binding.scopeKey, scopeBindings);
  }

  const bindingByScopeAlias = new Map<string, Map<string, Map<string, JsonTableColumnBinding>>>();
  const bindingByScopeName = new Map<string, Map<string, JsonTableColumnBinding>>();
  const duplicateNamesByScope = new Map<string, Set<string>>();
  for (const [scopeKey, scopeBindings] of bindingsByScope) {
    const byAlias = new Map<string, Map<string, JsonTableColumnBinding>>();
    const byName = new Map<string, JsonTableColumnBinding>();
    const duplicates = new Set<string>();
    for (const binding of scopeBindings) {
      const aliasKey = binding.referenceAlias.toLowerCase();
      const aliasColumns = byAlias.get(aliasKey) ?? new Map<string, JsonTableColumnBinding>();
      aliasColumns.set(binding.name.toLowerCase(), binding);
      byAlias.set(aliasKey, aliasColumns);
      const nameKey = binding.name.toLowerCase();
      if (byName.has(nameKey)) duplicates.add(nameKey);
      else byName.set(nameKey, binding);
    }
    for (const name of duplicates) byName.delete(name);
    bindingByScopeAlias.set(scopeKey, byAlias);
    bindingByScopeName.set(scopeKey, byName);
    duplicateNamesByScope.set(scopeKey, duplicates);
  }

  const sourceAliasKeys = new Set(sourceAliases.map((source) => source.scopeKey + "\u0000" + source.alias.toLowerCase()));
  const sourceTokenIndexes: number[] = [];
  const activeFromDepths = new Set<number>();
  const fromClauseEndWords = new Set(["where", "group", "order", "having", "limit", "offset", "union", "except", "intersect"]);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.value === ")") {
      for (const depth of activeFromDepths) {
        if (depth > token.depth) activeFromDepths.delete(depth);
      }
      continue;
    }
    if (token.value === "from") {
      activeFromDepths.add(token.depth);
      sourceTokenIndexes.push(index + 1);
    } else if (activeFromDepths.has(token.depth) && fromClauseEndWords.has(token.value)) {
      activeFromDepths.delete(token.depth);
    } else if (activeFromDepths.has(token.depth) && token.value === "join") {
      sourceTokenIndexes.push(index + 1);
    } else if (activeFromDepths.has(token.depth) && token.value === ",") {
      sourceTokenIndexes.push(index + 1);
    }
  }

  const tableSources = sourceTokenIndexes.map((sourceIndex) => {
    const sourceToken = tokens[sourceIndex];
    if (sourceToken?.value !== "json_each" || tokens[sourceIndex + 1]?.value !== "(") return false;
    const closeTokenIndex = tokens[sourceIndex + 1]?.matchingIndex;
    if (closeTokenIndex === undefined) return false;
    const asToken = tokens[closeTokenIndex + 1];
    const aliasToken = asToken?.value === "as" ? tokens[closeTokenIndex + 2] : asToken;
    const alias = sqlIdentifierValue(aliasToken);
    const scopeKey = sqlSelectScopeKeyAtToken(tokens, sourceIndex, scopes);
    return alias !== undefined && scopeKey !== undefined && sourceAliasKeys.has(scopeKey + "\u0000" + alias.toLowerCase());
  });

  const scopeSourceIndexes = new Map<string, number[]>();
  for (let index = 0; index < sourceTokenIndexes.length; index += 1) {
    const scopeKey = sqlSelectScopeKeyAtToken(tokens, sourceTokenIndexes[index]!, scopes);
    if (!scopeKey) continue;
    const indexes = scopeSourceIndexes.get(scopeKey) ?? [];
    indexes.push(index);
    scopeSourceIndexes.set(scopeKey, indexes);
  }

  const cteColumnsByName = sqlCteSchemas(tokens);
  const unqualifiedBindingsByScope = new Map<string, Map<string, JsonTableColumnBinding>>();
  const ambiguousBindingsByScope = new Map<string, Set<string>>();
  const onlyJsonTableSourcesByScope = new Map<string, boolean>();
  for (const [scopeKey] of bindingsByScope) {
    const sourceIndexes = scopeSourceIndexes.get(scopeKey) ?? [];
    onlyJsonTableSourcesByScope.set(scopeKey, sourceIndexes.length > 0 && sourceIndexes.every((index) => tableSources[index]));
    const inputColumnNames = new Set<string>();
    let hasUnknownTableSource = sourceIndexes.length === 0;
    for (const sourceIndex of sourceIndexes) {
      const sourceTokenIndex = sourceTokenIndexes[sourceIndex]!;
      if (tableSources[sourceIndex]) continue;
      const sourceName = sqlIdentifierValue(tokens[sourceTokenIndex]);
      if (sourceName && cteColumnsByName.has(sourceName.toLowerCase())) {
        const cteColumns = cteColumnsByName.get(sourceName.toLowerCase());
        if (cteColumns) for (const column of cteColumns) inputColumnNames.add(column);
        else hasUnknownTableSource = true;
        continue;
      }
      const sourceTable = sourceName ? tables.find((table) => table.name.toLowerCase() === sourceName.toLowerCase()) : undefined;
      if (!sourceTable) {
        hasUnknownTableSource = true;
        continue;
      }
      for (const column of sourceTable.columns) inputColumnNames.add(column.name.toLowerCase());
    }
    if (hasUnknownTableSource) continue;
    const byName = bindingByScopeName.get(scopeKey) ?? new Map<string, JsonTableColumnBinding>();
    const unqualified = new Map<string, JsonTableColumnBinding>();
    const ambiguous = new Set(duplicateNamesByScope.get(scopeKey) ?? []);
    for (const [name, binding] of byName) {
      if (inputColumnNames.has(name)) ambiguous.add(name);
      else unqualified.set(name, binding);
    }
    unqualifiedBindingsByScope.set(scopeKey, unqualified);
    ambiguousBindingsByScope.set(scopeKey, ambiguous);
  }

  const sourceAliasesByScope = new Map<string, Set<string>>();
  for (const sourceIndex of sourceTokenIndexes) {
    const scopeKey = sqlSelectScopeKeyAtToken(tokens, sourceIndex, scopes);
    if (!scopeKey) continue;
    const sourceToken = tokens[sourceIndex]!;
    let closeIndex = sourceIndex;
    if (sourceToken.value === "(" || tokens[sourceIndex + 1]?.value === "(") {
      const openIndex = sourceToken.value === "(" ? sourceIndex : sourceIndex + 1;
      closeIndex = tokens[openIndex]?.matchingIndex ?? openIndex;
    }
    const following = tokens[closeIndex + 1];
    const reservedSourceWords = new Set(["on", "using", "where", "join", "cross", "left", "right", "inner", "outer", "group", "order", "having", "limit", "offset", "union", "except", "intersect"]);
    const aliasToken = following?.value === "as" ? tokens[closeIndex + 2]
      : following && following.type !== "symbol" && !reservedSourceWords.has(following.value)
        ? following
        : undefined;
    const sourceName = sqlIdentifierValue(sourceToken);
    const aliases = sourceAliasesByScope.get(scopeKey) ?? new Set<string>();
    if (sourceName) aliases.add(sourceName.toLowerCase());
    const alias = sqlIdentifierValue(aliasToken);
    if (alias) aliases.add(alias.toLowerCase());
    sourceAliasesByScope.set(scopeKey, aliases);
  }

  const resolveAliasBindings = (scopeKey: string | undefined, alias: string): Map<string, JsonTableColumnBinding> | undefined => {
    let currentScopeKey = scopeKey;
    while (currentScopeKey) {
      const bindings = bindingByScopeAlias.get(currentScopeKey)?.get(alias.toLowerCase());
      if (bindings) return bindings;
      if (sourceAliasesByScope.get(currentScopeKey)?.has(alias.toLowerCase())) return undefined;
      currentScopeKey = scopes.scopesByKey.get(currentScopeKey)?.parentKey;
    }
    return undefined;
  };
  const resolveQualifiedBinding = (scopeKey: string | undefined, alias: string, column: string): JsonTableColumnBinding | undefined => {
    return resolveAliasBindings(scopeKey, alias)?.get(column.toLowerCase());
  };

  const projectionAliases = new Set<number>();
  const starReplacements: Array<{ start: number; end: number; text: string }> = [];
  for (let selectIndex = 0; selectIndex < tokens.length; selectIndex += 1) {
    const selectToken = tokens[selectIndex]!;
    if (selectToken.value !== "select") continue;
    const scopeKey = scopes.keyBySelectToken.get(selectIndex);
    let fromIndex = -1;
    for (let index = selectIndex + 1; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.depth !== selectToken.depth) continue;
      if (token.value === "from") {
        fromIndex = index;
        break;
      }
      if (["select", "union", "except", "intersect"].includes(token.value)) break;
    }
    if (fromIndex < 0) continue;
    let projectionStart = selectIndex + 1;
    if (tokens[projectionStart]?.value === "distinct" || tokens[projectionStart]?.value === "all") projectionStart += 1;
    let itemStart = projectionStart;
    for (let itemEnd = projectionStart; itemEnd <= fromIndex; itemEnd += 1) {
      const atBoundary = itemEnd === fromIndex || (tokens[itemEnd]?.depth === selectToken.depth && tokens[itemEnd]?.value === ",");
      if (!atBoundary) continue;
      const itemTokens = tokens.slice(itemStart, itemEnd);
      if (itemTokens.length === 3 && itemTokens[1]?.value === ".") {
        const alias = sqlIdentifierValue(itemTokens[0]);
        const column = sqlIdentifierValue(itemTokens[2]);
        const mapped = alias && column ? resolveQualifiedBinding(scopeKey, alias, column) : undefined;
        if (mapped) projectionAliases.add(itemTokens[0]!.start);
        if (itemTokens[2]?.value === "*") {
          const aliasBindings = alias ? resolveAliasBindings(scopeKey, alias) : undefined;
          const allColumns = aliasBindings ? [...aliasBindings.values()] : [];
          if (allColumns.length > 0) {
            starReplacements.push({
              start: itemTokens[0]!.start,
              end: itemTokens[2]!.end,
              text: allColumns.map((binding) => binding.expression + " AS " + quoteSqlIdentifier(binding.name)).join(", "),
            });
          }
        }
      } else if (scopeKey && onlyJsonTableSourcesByScope.get(scopeKey) && itemTokens.length === 1 && itemTokens[0]?.value === "*") {
        const allColumns = [...(bindingByScopeName.get(scopeKey)?.values() ?? [])];
        starReplacements.push({
          start: itemTokens[0]!.start,
          end: itemTokens[0]!.end,
          text: allColumns.map((binding) => binding.expression + " AS " + quoteSqlIdentifier(binding.name)).join(", "),
        });
      } else if (itemTokens.length === 1) {
        const column = sqlIdentifierValue(itemTokens[0]);
        if (scopeKey && column && unqualifiedBindingsByScope.get(scopeKey)?.has(column.toLowerCase())) projectionAliases.add(itemTokens[0]!.start);
      }
      itemStart = itemEnd + 1;
    }
  }

  const replacements = [...starReplacements];
  for (let index = 0; index + 2 < tokens.length; index += 1) {
    const alias = sqlIdentifierValue(tokens[index]);
    if (!alias || tokens[index + 1]?.value !== ".") continue;
    const columnToken = tokens[index + 2]!;
    const column = sqlIdentifierValue(columnToken);
    if (!column) continue;
    const scopeKey = sqlSelectScopeKeyAtToken(tokens, index, scopes);
    const binding = resolveQualifiedBinding(scopeKey, alias, column);
    if (!binding) continue;
    const suffix = projectionAliases.has(tokens[index]!.start) ? " AS " + quoteSqlIdentifier(binding.name) : "";
    replacements.push({ start: tokens[index]!.start, end: columnToken.end, text: binding.expression + suffix });
    index += 2;
  }

  if (unqualifiedBindingsByScope.size > 0 || ambiguousBindingsByScope.size > 0) {
    const excludedPredecessors = new Set(["as", "from", "join", "cross", "left", "right", "inner", "outer", "using"]);
    const reservedWords = new Set(["select", "from", "where", "join", "cross", "left", "right", "inner", "outer", "on", "using", "group", "by", "order", "having", "limit", "offset", "union", "except", "intersect", "distinct", "all", "as", "case", "when", "then", "else", "end", "and", "or", "not", "is", "null", "true", "false", "with", "recursive", "window", "over", "partition", "rows", "range", "between", "preceding", "following", "current", "unbounded", "asc", "desc", "collate", "filter", "escape", "like", "glob", "regexp", "match", "in", "exists"]);
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      const scopeKey = sqlSelectScopeKeyAtToken(tokens, index, scopes);
      if (!scopeKey) continue;
      const column = sqlIdentifierValue(token);
      if (!column || token.type === "quoted" && token.text.startsWith("'")) continue;
      if (token.type === "word" && reservedWords.has(token.value)) continue;
      if (tokens[index - 1]?.value === "." || tokens[index + 1]?.value === "." || tokens[index + 1]?.value === "(" || excludedPredecessors.has(tokens[index - 1]?.value ?? "")) continue;
      const name = column.toLowerCase();
      if (ambiguousBindingsByScope.get(scopeKey)?.has(name)) throw new TypeError("SQL column " + column + " is ambiguous");
      const binding = unqualifiedBindingsByScope.get(scopeKey)?.get(name);
      if (!binding) continue;
      const suffix = projectionAliases.has(token.start) ? " AS " + quoteSqlIdentifier(binding.name) : "";
      replacements.push({ start: token.start, end: token.end, text: binding.expression + suffix });
    }
  }

  if (replacements.length === 0) return query;
  replacements.sort((left, right) => left.start - right.start);
  let output = "";
  let copiedUntil = 0;
  for (const replacement of replacements) {
    if (replacement.start < copiedUntil) continue;
    output += query.slice(copiedUntil, replacement.start) + replacement.text;
    copiedUntil = replacement.end;
  }
  return output + query.slice(copiedUntil);
}

function normalizeMySqlJsonTable(query: string, tables: readonly SqlTable[]): string {
  let output = "";
  let copiedUntil = 0;
  const queryTokens = sqlTokens(query);
  const queryScopes = sqlSelectScopeInfo(queryTokens);
  const bindings: JsonTableColumnBinding[] = [];
  const sourceAliases: Array<{ alias: string; scopeKey: string }> = [];
  const tableAliases = new Map<string, Set<string>>();
  let nestedAliasIndex = 0;
  const allocateNestedAlias = () => {
    let alias: string;
    do {
      alias = `__grafana_json_table_nested_${nestedAliasIndex++}`;
    } while (query.toLowerCase().includes(alias));
    return alias;
  };

  for (let index = 0; index < query.length;) {
    const skipped = skipSqlNonCode(query, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (!/[A-Za-z_]/.test(query[index]!)) {
      index += 1;
      continue;
    }
    const nameStart = index;
    index += 1;
    while (isSqlWordCharacter(query[index])) index += 1;
    if (query.slice(nameStart, index).toLowerCase() !== "json_table") continue;
    const openIndex = skipSqlTrivia(query, index);
    if (query[openIndex] !== "(") continue;
    const closeIndex = findSqlClosingParenthesis(query, openIndex);
    if (closeIndex < 0) throw new TypeError("JSON_TABLE is missing a closing parenthesis");
    const bodyParts = splitSqlExpressions(query.slice(openIndex + 1, closeIndex));
    if (bodyParts.length !== 2) throw new TypeError("JSON_TABLE requires a document, row path, and COLUMNS clause");
    const documentExpression = bodyParts[0]!;
    const rowBody = bodyParts[1]!;
    const columnsWord = sqlWordsAtTopLevel(rowBody).find((word) => word.value === "columns");
    if (!columnsWord) throw new TypeError("JSON_TABLE requires a COLUMNS clause");
    const rowPathExpression = rowBody.slice(0, columnsWord.start).trim();
    if (!rowPathExpression) throw new TypeError("JSON_TABLE requires a row path expression");
    const columnsOpen = skipSqlTrivia(rowBody, columnsWord.end);
    if (rowBody[columnsOpen] !== "(") throw new TypeError("JSON_TABLE COLUMNS requires parentheses");
    const columnsClose = findSqlClosingParenthesis(rowBody, columnsOpen);
    if (columnsClose < 0 || rowBody.slice(columnsClose + 1).trim()) throw new TypeError("JSON_TABLE COLUMNS clause is malformed");

    const allTokens = sqlTokens(query);
    const aliasTrivia = skipSqlTrivia(query, closeIndex + 1);
    let aliasTokenIndex = allTokens.findIndex((token) => token.start >= aliasTrivia);
    if (aliasTokenIndex >= 0 && allTokens[aliasTokenIndex]?.value === "as") aliasTokenIndex += 1;
    const aliasToken = allTokens[aliasTokenIndex];
    const alias = sqlIdentifierValue(aliasToken);
    if (!alias) throw new TypeError("JSON_TABLE requires a table alias");
    const reservedAliasWords = new Set(["where", "join", "left", "right", "inner", "cross", "outer", "on", "using", "group", "order", "having", "limit", "offset", "union", "except", "intersect", "window", "returning"]);
    if (reservedAliasWords.has(alias.toLowerCase())) throw new TypeError("JSON_TABLE requires a table alias");
    const tableTokenIndex = queryTokens.findIndex((token) => token.start === nameStart);
    const scopeKey = sqlSelectScopeKeyAtToken(queryTokens, tableTokenIndex, queryScopes) ?? "unscoped";
    const aliasesInScope = tableAliases.get(scopeKey) ?? new Set<string>();
    if (aliasesInScope.has(alias.toLowerCase())) throw new TypeError(`JSON_TABLE table alias ${alias} is duplicated`);
    aliasesInScope.add(alias.toLowerCase());
    tableAliases.set(scopeKey, aliasesInScope);

    const parsedColumns = parseJsonTableColumns(rowBody.slice(columnsOpen + 1, columnsClose), alias, allocateNestedAlias, scopeKey);
    const names = new Set<string>();
    for (const column of parsedColumns.bindings) {
      const name = column.name.toLowerCase();
      if (names.has(name)) throw new TypeError(`JSON_TABLE has duplicate column ${column.name}`);
      names.add(name);
    }
    bindings.push(...parsedColumns.bindings);
    sourceAliases.push(...parsedColumns.sourceAliases.map((sourceAlias) => ({ alias: sourceAlias, scopeKey })));
    const relation = `json_each(_grafana_json_table_rows(${documentExpression}, ${rowPathExpression})) AS ${quoteSqlIdentifier(alias)}${parsedColumns.joins.length > 0 ? ` ${parsedColumns.joins.join(" ")}` : ""}`;
    output += query.slice(copiedUntil, nameStart) + relation;
    copiedUntil = aliasToken!.end;
    index = copiedUntil;
  }
  const normalized = copiedUntil === 0 ? query : output + query.slice(copiedUntil);
  return bindings.length === 0 ? normalized : replaceJsonTableColumnReferences(normalized, bindings, sourceAliases, tables);
}

const sqlExpressionBoundaries = new Set(["+", "-", "*", "/", "%", ",", "=", "<", ">", "<=", ">=", "!=", "<>", "||", "and", "or", "where", "on", "when", "then", "else", "select", "as", "by", "having", "limit", "offset"]);

function sqlExpressionStart(tokens: SqlToken[], endIndex: number, depth: number): number {
  let cursor = endIndex;
  let start = endIndex;
  while (cursor >= 0) {
    const token = tokens[cursor]!;
    if (token.depth < depth) break;
    if (token.depth === depth && sqlExpressionBoundaries.has(token.value)) break;
    if (token.value === ")" && token.matchingIndex !== undefined) {
      const opening = token.matchingIndex;
      start = opening;
      cursor = opening - 1;
      const functionName = tokens[cursor];
      if (functionName?.type === "word" && functionName.depth === depth) {
        start = cursor;
        cursor -= 1;
      }
      continue;
    }
    start = cursor;
    cursor -= 1;
    if (token.depth === depth && cursor >= 0 && tokens[cursor]?.value === ".") {
      start = cursor;
      cursor -= 1;
      if (tokens[cursor]?.type === "word" || tokens[cursor]?.type === "quoted") {
        start = cursor;
        cursor -= 1;
      }
    }
  }
  return start;
}

function sqlExpressionEnd(tokens: SqlToken[], startIndex: number, depth: number): number {
  let cursor = startIndex;
  let end = startIndex;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (cursor > startIndex && token.depth === depth && sqlExpressionBoundaries.has(token.value)) break;
    if (token.depth < depth) break;
    end = cursor;
    if (token.value === "(" && token.matchingIndex !== undefined) {
      end = token.matchingIndex;
      cursor = token.matchingIndex + 1;
      continue;
    }
    cursor += 1;
  }
  return end;
}

function normalizeMySqlIntervalArithmetic(query: string): string {
  let normalized = query;
  for (let iteration = 0; iteration < query.length; iteration += 1) {
    const tokens = sqlTokens(normalized);
    let replacement: { start: number; end: number; value: string } | undefined;
    for (let intervalIndex = 0; intervalIndex < tokens.length; intervalIndex += 1) {
      const intervalToken = tokens[intervalIndex]!;
      if (intervalToken.type !== "word" || intervalToken.value !== "interval") continue;
      let unitIndex = intervalIndex + 1;
      while (unitIndex < tokens.length) {
        const token = tokens[unitIndex]!;
        if (token.depth < intervalToken.depth) break;
        if (token.depth === intervalToken.depth && token.type === "word" && mysqlDateUnits.has(token.value.toUpperCase())) break;
        unitIndex += 1;
      }
      const unitToken = tokens[unitIndex];
      if (!unitToken || unitToken.type !== "word") continue;
      const unit = unitToken.value.toUpperCase();
      const amount = normalized.slice(intervalToken.end, unitToken.start).trim();
      if (!amount) continue;
      const previous = tokens[intervalIndex - 1];
      if (previous?.depth === intervalToken.depth && (previous.value === "+" || previous.value === "-")) {
        const operandIndex = intervalIndex - 2;
        if (operandIndex < 0) continue;
        const operandStartIndex = sqlExpressionStart(tokens, operandIndex, intervalToken.depth);
        const operandStart = tokens[operandStartIndex]?.start;
        if (operandStart === undefined) continue;
        const sign = previous.value === "-" ? -1 : 1;
        const operand = normalized.slice(operandStart, previous.start).trim();
        replacement = {
          start: operandStart,
          end: unitToken.end,
          value: `_grafana_date_add(${operand}, ${amount}, ${sqlStringLiteral(unit)}, ${sign})`,
        };
        break;
      }
      const following = tokens[unitIndex + 1];
      if (following?.depth === intervalToken.depth && following.value === "+") {
        const operandIndex = unitIndex + 2;
        if (operandIndex >= tokens.length) continue;
        const operandEndIndex = sqlExpressionEnd(tokens, operandIndex, intervalToken.depth);
        const operandEnd = tokens[operandEndIndex]?.end;
        if (operandEnd === undefined) continue;
        const operand = normalized.slice(following.end, operandEnd).trim();
        replacement = {
          start: intervalToken.start,
          end: operandEnd,
          value: `_grafana_date_add(${operand}, ${amount}, ${sqlStringLiteral(unit)}, 1)`,
        };
        break;
      }
    }
    if (!replacement) return normalized;
    normalized = normalized.slice(0, replacement.start) + replacement.value + normalized.slice(replacement.end);
  }
  return normalized;
}

function normalizeMySqlDateSyntax(query: string): string {
  let output = "";
  let copiedUntil = 0;
  for (let index = 0; index < query.length;) {
    const skipped = skipSqlNonCode(query, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (!/[A-Za-z_]/.test(query[index]!)) {
      index += 1;
      continue;
    }
    const nameStart = index;
    index += 1;
    while (isSqlWordCharacter(query[index])) index += 1;
    const name = query.slice(nameStart, index).toLowerCase();
    const openIndex = skipSqlTrivia(query, index);
    if (["date", "time", "timestamp"].includes(name) && ["'", "\""].includes(query[openIndex] ?? "")) {
      const literalEnd = skipSqlNonCode(query, openIndex);
      if (literalEnd !== undefined) {
        output += query.slice(copiedUntil, nameStart) + query.slice(openIndex, literalEnd);
        copiedUntil = literalEnd;
        index = literalEnd;
        continue;
      }
    }
    if (query[openIndex] !== "(" || !mysqlRewrittenDateFunctions.has(name)) continue;
    const closeIndex = findSqlClosingParenthesis(query, openIndex);
    if (closeIndex < 0) continue;
    const body = query.slice(openIndex + 1, closeIndex);
    const replacement = rewriteMySqlDateFunction(name, body);
    if (replacement === undefined) continue;
    output += query.slice(copiedUntil, nameStart) + replacement;
    copiedUntil = closeIndex + 1;
    index = copiedUntil;
  }
  const normalized = copiedUntil === 0 ? query : output + query.slice(copiedUntil);
  return normalizeMySqlIntervalArithmetic(normalized);
}

// Words after which an expression starts.
const sqlExpressionLeadWords = new Set([
  "select", "distinct", "all", "where", "and", "or", "xor", "not", "on", "when", "then", "else", "case", "having", "by", "between",
  "limit", "offset", "interval", "separator",
]);

// Words that are neither a column nor, unless listed below, the name of a function.
const sqlReservedWords = new Set([
  ...sqlExpressionLeadWords, "any", "as", "asc", "binary", "collate", "cross", "desc", "div", "end", "escape", "except", "exists", "filter",
  "from", "group", "in", "inner", "intersect", "is", "join", "left", "like", "mod", "natural", "order", "outer", "over", "partition",
  "regexp", "right", "rlike", "some", "union", "using", "values", "window", "with",
]);
const sqlReservedFunctionNames = new Set(["left", "right", "mod"]);

const sqlArithmeticOperators = new Set(["+", "-", "*", "/", "%"]);
const sqlComparisonOperators = new Set(["=", "<", ">", "<=", ">=", "!=", "<>"]);

const mysqlTemporalFunctions = new Set([
  "adddate", "curdate", "current_date", "current_timestamp", "date", "date_add", "date_sub", "from_days", "from_unixtime", "last_day", "now",
  "str_to_date", "subdate", "timestamp", "timestampadd",
]);

function sqlTokensTouch(left: SqlToken | undefined, right: SqlToken | undefined): boolean {
  return left !== undefined && right !== undefined && left.end === right.start;
}

function isSqlComparison(tokens: SqlToken[], index: number): boolean {
  if (!sqlComparisonOperators.has(tokens[index]?.value ?? "") || tokens[index]!.type !== "symbol") return false;
  // `->`, `->>`, `<<`, `>>`, `<=>`, `==` and `:=` arrive as several symbols.
  const isPart = (token: SqlToken | undefined) => token?.type === "symbol" && /^[-<>=!:]+$/.test(token.value);
  const previous = tokens[index - 1];
  const next = tokens[index + 1];
  return !(sqlTokensTouch(previous, tokens[index]) && isPart(previous)) && !(sqlTokensTouch(tokens[index], next) && isPart(next) && next!.value !== "-");
}

function isSqlOperandEnd(token: SqlToken | undefined): boolean {
  if (!token) return false;
  if (token.type === "symbol") return token.value === ")";
  return token.type !== "word" || !sqlReservedWords.has(token.value) || token.value === "end";
}

function isSqlUnaryOperator(tokens: SqlToken[], index: number): boolean {
  const token = tokens[index];
  return token?.type === "symbol" && ["-", "+", "~", "!"].includes(token.value) && !isSqlOperandEnd(tokens[index - 1]);
}

function isSqlNameOrLiteral(token: SqlToken | undefined): boolean {
  return token !== undefined && token.type !== "symbol" && !(token.type === "word" && sqlReservedWords.has(token.value));
}

function isSqlFunctionName(token: SqlToken | undefined): boolean {
  return token?.type === "word" && (!sqlReservedWords.has(token.value) || sqlReservedFunctionNames.has(token.value));
}

/** The first token of the literal, column, call or parenthesized expression that ends at `end`. */
function sqlOperandStart(tokens: SqlToken[], end: number): number | undefined {
  const token = tokens[end];
  if (token?.value === ")") {
    const open = token.matchingIndex;
    if (open === undefined) return undefined;
    const previous = tokens[open - 1];
    if (isSqlFunctionName(previous)) return tokens[open - 2]?.value === "." ? undefined : open - 1;
    return previous === undefined || previous.type === "symbol" || (previous.type === "word" && sqlExpressionLeadWords.has(previous.value)) ? open : undefined;
  }
  if (!isSqlNameOrLiteral(token)) return undefined;
  let start = end;
  while (tokens[start - 1]?.value === ".") {
    const qualifier = tokens[start - 2];
    if (token!.type === "number" && !sqlTokensTouch(qualifier, tokens[start - 1])) return start - 1;
    if (!isSqlNameOrLiteral(qualifier) || qualifier!.type === "number") return undefined;
    start -= 2;
  }
  return start;
}

/** The last token of the literal, column, call or parenthesized expression that starts at `start`. */
function sqlOperandEnd(tokens: SqlToken[], start: number): number | undefined {
  const token = tokens[start];
  let end: number;
  if (token?.value === "(") {
    if (token.matchingIndex === undefined) return undefined;
    end = token.matchingIndex;
  } else if (isSqlFunctionName(token) && tokens[start + 1]?.value === "(") {
    if (tokens[start + 1]!.matchingIndex === undefined) return undefined;
    end = tokens[start + 1]!.matchingIndex!;
  } else if (token?.value === "." && tokens[start + 1]?.type === "number") {
    end = start + 1;
  } else {
    if (!isSqlNameOrLiteral(token)) return undefined;
    end = start;
    while (tokens[end + 1]?.value === ".") {
      if (!isSqlNameOrLiteral(tokens[end + 2])) return undefined;
      end += 2;
    }
  }
  const next = tokens[end + 1];
  // These bind tighter than arithmetic, so the operand does not end here.
  const continues = next !== undefined && (
    ["(", "[", "^", ":"].includes(next.value) || ["collate", "over", "filter"].includes(next.value) || next.type === "quoted" ||
    (next.value === "-" && sqlTokensTouch(next, tokens[end + 2]) && tokens[end + 2]!.value === ">") ||
    (tokens[end]!.type === "number" && next.type === "word" && sqlTokensTouch(tokens[end], next))
  );
  return continues ? undefined : end;
}

/** Whether these tokens are only numbers, combined by arithmetic. */
function isSqlNumericConstant(tokens: SqlToken[], start: number, end: number): boolean {
  let hasNumber = false;
  for (let index = start; index <= end; index += 1) {
    const token = tokens[index]!;
    if (token.type === "number") hasNumber = true;
    else if (token.type !== "symbol" || !(sqlArithmeticOperators.has(token.value) || ["(", ")", "."].includes(token.value))) return false;
  }
  return hasNumber;
}

function sqlNumericConstantAfter(tokens: SqlToken[], start: number): number | undefined {
  let index = start;
  while (isSqlUnaryOperator(tokens, index) && tokens[index]!.value !== "!") index += 1;
  const end = sqlOperandEnd(tokens, index);
  return end !== undefined && isSqlNumericConstant(tokens, index, end) ? end : undefined;
}

function isSqlNumericConstantBefore(tokens: SqlToken[], end: number): boolean {
  const start = sqlOperandStart(tokens, end);
  if (start === undefined || !isSqlNumericConstant(tokens, start, end)) return false;
  // In `document -> 1` the number is an array index.
  return tokens[start - 1]?.value !== ">" || isSqlComparison(tokens, start - 1);
}

/**
 * Gives operators their MySQL meaning where SQLite's differs: `/` divides integers exactly, `%` keeps fractions, `||` is OR,
 * a number compares with text as a number, and `\` escapes LIKE wildcards. An operand this cannot delimit keeps its SQL.
 */
function normalizeMySqlOperators(query: string, tables: SqlTable[]): string {
  const tokens = sqlTokens(query);
  const before = new Map<number, string>();
  const replaced = new Map<number, string>();
  const after = new Map<number, string>();
  const wrap = (start: number, end: number, prefix: string, suffix: string) => {
    before.set(start, prefix + (before.get(start) ?? ""));
    after.set(end, (after.get(end) ?? "") + suffix);
  };
  const columnTypes = new Map<string, Set<SqlColumn["type"]>>();
  for (const column of tables.flatMap((table) => table.columns)) {
    const name = column.name.toLowerCase();
    columnTypes.set(name, (columnTypes.get(name) ?? new Set()).add(column.type));
  }
  const typesOf = (token: SqlToken) => columnTypes.get(sqlIdentifierValue(token)?.toLowerCase() ?? "");
  const isTimeColumn = (start: number, end: number) => !["(", ")"].includes(tokens[end]!.value) && tokens[start]!.type !== "number" && typesOf(tokens[end]!)?.has("time") === true;

  // `%` binds like `*` and `/`, from left to right, so its left operand is everything before it at that level.
  // Each `%` remembers where that starts, or a long chain would be walked again for every one of them.
  const productStarts = new Map<number, number | undefined>();
  const productStart = (index: number): number | undefined => {
    let start = sqlOperandStart(tokens, index - 1);
    while (start !== undefined) {
      while (isSqlUnaryOperator(tokens, start - 1)) start -= 1;
      if (productStarts.has(start - 1)) return productStarts.get(start - 1);
      if (!["*", "/", "%"].includes(tokens[start - 1]?.value ?? "") || !isSqlOperandEnd(tokens[start - 2])) break;
      start = sqlOperandStart(tokens, start - 2);
    }
    const lead = start === undefined ? undefined : tokens[start - 1];
    if (!lead) return start;
    const leadIsArrow = lead.value === ">" && !isSqlComparison(tokens, start! - 1);
    const startsOperand = lead.type === "symbol" ? !leadIsArrow && ![".", ")", "^", ":", "@"].includes(lead.value) : sqlExpressionLeadWords.has(lead.value);
    return startsOperand ? start : undefined;
  };
  const rewriteRemainder = (index: number) => {
    const start = productStart(index);
    productStarts.set(index, start);
    if (start === undefined) return;
    let end: number | undefined = index + 1;
    while (isSqlUnaryOperator(tokens, end)) end += 1;
    end = sqlOperandEnd(tokens, end);
    if (end === undefined) return;
    wrap(start, end, "_grafana_mod(", ")");
    replaced.set(index, ",");
  };

  // `+ 0` is how MySQL itself converts text to a number: it reads the leading digits, and text without any is 0.
  const compareAsNumber = (start: number, end: number, constant: string) => {
    const operand = tokens[start]!;
    if (start === end && operand.type === "number") return;
    if (isTimeColumn(start, end)) return;
    if (tokens[end]!.value !== ")") {
      const types = typesOf(tokens[end]!);
      if (types?.size === 1 && types.has("number")) return;
    }
    const isTemporal = tokens.slice(start, end + 1).some((token) => typesOf(token)?.has("time") || mysqlTemporalFunctions.has(token.value));
    if (isTemporal && /^\d{8}(?:\d{6})?$/.test(constant)) return;
    wrap(start, end, "(", " + 0)");
  };
  const comparedOperandBefore = (index: number): [number, number] | undefined => {
    const start = sqlOperandStart(tokens, index);
    if (start === undefined) return undefined;
    const lead = tokens[start - 1];
    const startsExpression = lead === undefined || ["(", ",", "||", "&&"].includes(lead.value) || (lead.type === "word" && sqlExpressionLeadWords.has(lead.value) && lead.value !== "interval");
    return startsExpression ? [start, index] : undefined;
  };
  const comparedOperandAfter = (index: number): [number, number] | undefined => {
    const end = sqlOperandEnd(tokens, index);
    return end === undefined || sqlArithmeticOperators.has(tokens[end + 1]?.value ?? "") ? undefined : [index, end];
  };
  const constantText = (start: number, end: number) => query.slice(tokens[start]!.start, tokens[end]!.end);
  // Time columns hold `YYYY-MM-DD HH:MM:SS`, so a literal in ISO 8601 form has to be written the same way.
  const rewriteTimeLiteral = (index: number) => {
    const token = tokens[index];
    if (token?.type !== "quoted" || !/^'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?'$/.test(token.text)) return;
    const literal = token.text.slice(1, -1);
    const time = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(literal) ? literal : `${literal}Z`);
    if (Number.isFinite(time.getTime())) replaced.set(index, sqlStringLiteral(sqlDateTime(time)));
  };
  const rewriteComparison = (index: number) => {
    const left = comparedOperandBefore(index - 1);
    const right = comparedOperandAfter(index + 1);
    if (left && isTimeColumn(...left)) rewriteTimeLiteral(index + 1);
    if (right && isTimeColumn(...right)) rewriteTimeLiteral(index - 1);
    const constantEnd = sqlNumericConstantAfter(tokens, index + 1);
    if (constantEnd !== undefined) {
      if (left && !isSqlNumericConstantBefore(tokens, index - 1)) compareAsNumber(...left, constantText(index + 1, constantEnd));
    } else if (right && isSqlNumericConstantBefore(tokens, index - 1)) {
      compareAsNumber(...right, constantText(sqlOperandStart(tokens, index - 1)!, index - 1));
    }
  };
  const rewriteBetween = (index: number) => {
    const left = comparedOperandBefore(tokens[index - 1]?.value === "not" ? index - 2 : index - 1);
    if (!left) return;
    if (isTimeColumn(...left)) {
      rewriteTimeLiteral(index + 1);
      if (tokens[index + 2]?.value === "and") rewriteTimeLiteral(index + 3);
      return;
    }
    const lowEnd = sqlNumericConstantAfter(tokens, index + 1);
    if (lowEnd === undefined || tokens[lowEnd + 1]?.value !== "and" || sqlNumericConstantAfter(tokens, lowEnd + 2) === undefined) return;
    compareAsNumber(...left, constantText(index + 1, lowEnd));
  };
  const rewriteIn = (index: number) => {
    const close = tokens[index + 1]?.value === "(" ? tokens[index + 1]!.matchingIndex : undefined;
    const left = comparedOperandBefore(tokens[index - 1]?.value === "not" ? index - 2 : index - 1);
    if (close === undefined || !left) return;
    let start = index + 2;
    for (let end = start; end <= close; end += 1) {
      if (end !== close && !(tokens[end]!.value === "," && tokens[end]!.depth === tokens[index + 1]!.depth + 1)) continue;
      if (start === end || !isSqlNumericConstant(tokens, start, end - 1)) return;
      start = end + 1;
    }
    compareAsNumber(...left, constantText(index + 2, index + 2));
  };
  const rewriteLike = (index: number) => {
    const end = sqlOperandEnd(tokens, index + 1);
    if (end === undefined || tokens[end + 1]?.value === "escape") return;
    const pattern = tokens[index + 1]!;
    if (end === index + 1 && (pattern.type === "number" || (pattern.text.startsWith("'") && !pattern.text.includes("\\")))) return;
    after.set(end, `${after.get(end) ?? ""} ESCAPE char(92)`);
  };

  for (const [index, token] of tokens.entries()) {
    if (token.type === "symbol") {
      if (token.value === "/") replaced.set(index, " * 1.0 /");
      else if (token.value === "||") replaced.set(index, " OR ");
      else if (token.value === "%") rewriteRemainder(index);
      else if (isSqlComparison(tokens, index)) rewriteComparison(index);
    } else if (token.type === "word") {
      if (token.value === "between") rewriteBetween(index);
      else if (token.value === "in") rewriteIn(index);
      else if (token.value === "like") rewriteLike(index);
    }
  }
  if (before.size === 0 && replaced.size === 0 && after.size === 0) return query;
  let output = "";
  let copiedUntil = 0;
  for (const [index, token] of tokens.entries()) {
    output += query.slice(copiedUntil, token.start) + (before.get(index) ?? "") + (replaced.get(index) ?? token.text) + (after.get(index) ?? "");
    copiedUntil = token.end;
  }
  return output + query.slice(copiedUntil);
}

const sqlDateHelperSource = String.raw`
    const mysqlWeekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const mysqlMonths = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const mysqlPad = (value, width = 2) => String(value).padStart(width, "0");
    const mysqlInteger = (value) => typeof value === "bigint" ? sqliteInteger(value) : Number.isSafeInteger(value) ? sqliteInteger(value) : value;
    const mysqlEscapeRegex = (value) => [...String(value)].map((character) => "\\.^$|?*+()[]{}".includes(character) ? "\\" + character : character).join("");
    const mysqlFraction = (microsecond) => microsecond === 0 ? "" : "." + mysqlPad(microsecond, 6).replace(/0+$/, "");
    const mysqlDaysInMonth = (year, month) => {
      const date = new Date(0);
      date.setUTCFullYear(year, month, 0);
      date.setUTCHours(0, 0, 0, 0);
      return date.getUTCDate();
    };
    const mysqlDateValid = (parts, allowIncomplete = false) => {
      if (!Number.isInteger(parts.year) || parts.year < 0 || parts.year > 9999) return false;
      if (!Number.isInteger(parts.month) || parts.month < 0 || parts.month > 12) return false;
      if (!Number.isInteger(parts.day) || parts.day < 0 || parts.day > 31) return false;
      if (!allowIncomplete && (parts.month === 0 || parts.day === 0)) return false;
      return parts.month === 0 || parts.day === 0 || parts.day <= mysqlDaysInMonth(parts.year, parts.month);
    };
    const mysqlDatePartsValid = (parts) => Number.isInteger(parts.year) && parts.year >= 0 && parts.year <= 9999
      && Number.isInteger(parts.month) && parts.month >= 0 && parts.month <= 12
      && Number.isInteger(parts.day) && parts.day >= 0 && parts.day <= 31;
    const mysqlUtcMillis = (parts) => {
      const date = new Date(0);
      date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
      date.setUTCHours(parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0, Math.floor((parts.microsecond ?? 0) / 1000));
      return date.getTime();
    };
    const mysqlPartsFromMillis = (millis, microRemainder = 0) => {
      const date = new Date(millis);
      return {
        year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
        hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds(),
        microsecond: date.getUTCMilliseconds() * 1000 + microRemainder, hasTime: true, timeOnly: false,
      };
    };
    const mysqlDateParts = (value) => {
      if (value == null) return null;
      let source = typeof value === "string" ? value.trim() : String(value);
      if (source.length === 0) return null;
      const timeMatch = /^([+-])?(\d{1,3}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,9}))?)?$/.exec(source);
      if (timeMatch) {
        const hour = Number(timeMatch[2]);
        const minute = Number(timeMatch[3]);
        const second = Number(timeMatch[4] ?? 0);
        const microsecond = Number((timeMatch[5] ?? "").padEnd(6, "0").slice(0, 6));
        if (hour > 838 || minute > 59 || second > 59) return null;
        return { year: 0, month: 0, day: 0, hour, minute, second, microsecond, negative: timeMatch[1] === "-", hasTime: true, timeOnly: true };
      }
      if (/^\d{6}$/.test(source)) {
        const shortYear = Number(source.slice(0, 2));
        source = String(shortYear < 70 ? 2000 + shortYear : 1900 + shortYear) + "-" + source.slice(2, 4) + "-" + source.slice(4, 6);
      } else if (/^\d{8}$/.test(source)) {
        source = source.slice(0, 4) + "-" + source.slice(4, 6) + "-" + source.slice(6, 8);
      } else if (/^\d{12}$/.test(source)) {
        const shortYear = Number(source.slice(0, 2));
        source = String(shortYear < 70 ? 2000 + shortYear : 1900 + shortYear) + "-" + source.slice(2, 4) + "-" + source.slice(4, 6) + " " + source.slice(6, 8) + ":" + source.slice(8, 10) + ":" + source.slice(10, 12);
      } else if (/^\d{14}$/.test(source)) {
        source = source.slice(0, 4) + "-" + source.slice(4, 6) + "-" + source.slice(6, 8) + " " + source.slice(8, 10) + ":" + source.slice(10, 12) + ":" + source.slice(12, 14);
      }
      const match = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ Tt](\d{1,3}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,9}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(source);
      if (!match) return null;
      const parts = {
        year: String(match[1] ?? "").length <= 2 ? (Number(match[1]) < 70 ? 2000 + Number(match[1]) : 1900 + Number(match[1])) : Number(match[1]),
        month: Number(match[2]), day: Number(match[3]), hour: Number(match[4] ?? 0),
        minute: Number(match[5] ?? 0), second: Number(match[6] ?? 0),
        microsecond: Number((match[7] ?? "").padEnd(6, "0").slice(0, 6)), hasTime: match[4] !== undefined, timeOnly: false,
      };
      if (parts.hour > 23 || parts.minute > 59 || parts.second > 59 || !mysqlDateValid(parts, true)) return null;
      const zone = match[8];
      if (zone && zone !== "Z" && parts.month !== 0 && parts.day !== 0) {
        const digits = zone.slice(1).replace(":", "");
        const offset = (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * (zone[0] === "+" ? 1 : -1);
        return mysqlPartsFromMillis(mysqlUtcMillis(parts) - offset * 60_000, parts.microsecond % 1000);
      }
      return parts;
    };
    const mysqlDateString = (parts, includeTime = parts.hasTime) => {
      if (parts.timeOnly) return mysqlTimeString(parts);
      const date = mysqlPad(parts.year, 4) + "-" + mysqlPad(parts.month) + "-" + mysqlPad(parts.day);
      return includeTime ? date + " " + mysqlPad(parts.hour) + ":" + mysqlPad(parts.minute) + ":" + mysqlPad(parts.second) + mysqlFraction(parts.microsecond) : date;
    };
    const mysqlTimeString = (parts) => (parts.negative ? "-" : "") + mysqlPad(parts.hour) + ":" + mysqlPad(parts.minute) + ":" + mysqlPad(parts.second) + mysqlFraction(parts.microsecond);
    const mysqlEpochMicros = (parts) => BigInt(mysqlUtcMillis(parts)) * 1000n + BigInt((parts.microsecond ?? 0) % 1000);
    const mysqlFromEpochMicros = (value) => {
      let milliseconds = value / 1000n;
      let remainder = value % 1000n;
      if (remainder < 0) { milliseconds -= 1n; remainder += 1000n; }
      return mysqlPartsFromMillis(Number(milliseconds), Number(remainder));
    };
    const mysqlDayOrdinal = (parts) => Math.floor(mysqlUtcMillis({ ...parts, hour: 0, minute: 0, second: 0, microsecond: 0 }) / 86_400_000);
    const mysqlDayOfWeek = (parts) => new Date(mysqlUtcMillis({ ...parts, hour: 0, minute: 0, second: 0, microsecond: 0 })).getUTCDay();
    const mysqlWeekStart = (year, mode) => {
      const monday = (mode & 1) === 1;
      const firstWeekday = monday ? 1 : 0;
      const isoLike = [1, 3, 4, 6].includes(mode);
      const jan1 = mysqlDayOrdinal({ year, month: 1, day: 1 });
      if (isoLike) {
        const jan4 = mysqlDayOrdinal({ year, month: 1, day: 4 });
        const offset = (new Date(jan4 * 86_400_000).getUTCDay() - firstWeekday + 7) % 7;
        return jan4 - offset;
      }
      const offset = (new Date(jan1 * 86_400_000).getUTCDay() - firstWeekday + 7) % 7;
      return jan1 + (offset === 0 ? 0 : 7 - offset);
    };
    const mysqlWeekInfo = (parts, modeValue = 0, includeWeekYear = false) => {
      const mode = Math.abs(Math.trunc(Number(modeValue) || 0)) & 7;
      const day = mysqlDayOrdinal(parts);
      const thisYearStart = mysqlWeekStart(parts.year, mode);
      const nextYearStart = mysqlWeekStart(parts.year + 1, mode);
      let weekYear = parts.year;
      let week;
      if (day < thisYearStart) {
        if (includeWeekYear || (mode & 2) !== 0) {
          weekYear -= 1;
          week = Math.floor((day - mysqlWeekStart(weekYear, mode)) / 7) + 1;
        } else week = 0;
      } else if (day >= nextYearStart && (includeWeekYear || (mode & 2) !== 0)) {
        weekYear += 1;
        week = 1;
      } else week = Math.floor((day - thisYearStart) / 7) + 1;
      return { week, year: weekYear };
    };
    const mysqlTwoDigitYear = (year) => year % 100;
    const mysqlDayOrdinalInYear = (parts) => {
      if (parts.month === 0 || parts.day === 0) return 0;
      const current = mysqlDayOrdinal(parts);
      const start = mysqlDayOrdinal({ year: parts.year, month: 1, day: 1 });
      return current - start + 1;
    };
    const mysqlFormatDate = (value, format, timeOnly = false) => {
      if (value == null || format == null) return null;
      const parts = mysqlDateParts(value);
      if (!parts) return null;
      const weekday = parts.timeOnly ? 0 : mysqlDayOfWeek(parts);
      const week0 = mysqlWeekInfo(parts, 0).week;
      const week1 = mysqlWeekInfo(parts, 1).week;
      const week2 = mysqlWeekInfo(parts, 2, true);
      const week3 = mysqlWeekInfo(parts, 3, true);
      const hour12 = parts.hour % 12 || 12;
      const ordinal = parts.day % 100 >= 11 && parts.day % 100 <= 13 ? "th" : parts.day % 10 === 1 ? "st" : parts.day % 10 === 2 ? "nd" : parts.day % 10 === 3 ? "rd" : "th";
      const tokens = {
        a: mysqlWeekdays[weekday].slice(0, 3), b: mysqlMonths[Math.max(0, parts.month - 1)]?.slice(0, 3) ?? "",
        c: String(parts.month), D: String(parts.day) + ordinal, d: mysqlPad(parts.day), e: String(parts.day),
        f: mysqlPad(parts.microsecond, 6), H: mysqlPad(parts.hour), h: mysqlPad(hour12), I: mysqlPad(hour12),
        i: mysqlPad(parts.minute), j: mysqlPad(mysqlDayOrdinalInYear(parts), 3), k: String(parts.hour), l: String(hour12),
        M: mysqlMonths[Math.max(0, parts.month - 1)] ?? "", m: mysqlPad(parts.month), p: parts.hour < 12 ? "AM" : "PM",
        r: mysqlPad(hour12) + ":" + mysqlPad(parts.minute) + ":" + mysqlPad(parts.second) + " " + (parts.hour < 12 ? "AM" : "PM"),
        S: mysqlPad(parts.second), s: mysqlPad(parts.second), T: mysqlPad(parts.hour) + ":" + mysqlPad(parts.minute) + ":" + mysqlPad(parts.second),
        U: mysqlPad(week0), u: mysqlPad(week1), V: mysqlPad(week2.week), v: mysqlPad(week3.week),
        W: mysqlWeekdays[weekday], w: String(weekday), X: mysqlPad(week2.year, 4), x: mysqlPad(week3.year, 4),
        Y: mysqlPad(parts.year, 4), y: mysqlPad(mysqlTwoDigitYear(parts.year)), "%": "%",
      };
      let result = "";
      const text = String(format);
      for (let index = 0; index < text.length; index += 1) {
        if (text[index] !== "%" || index + 1 >= text.length) { result += text[index]; continue; }
        const code = text[++index];
        result += Object.hasOwn(tokens, code) ? tokens[code] : code;
      }
      return result;
    };
    const mysqlGetFormat = (type, style) => {
      if (type == null || style == null) return null;
      const normalizedType = String(type).toUpperCase();
      const normalizedStyle = String(style).toUpperCase();
      const patterns = {
        DATE: { USA: "%m.%d.%Y", JIS: "%Y-%m-%d", ISO: "%Y-%m-%d", EUR: "%d.%m.%Y", INTERNAL: "%Y%m%d" },
        TIME: { USA: "%h:%i:%s %p", JIS: "%H:%i:%s", ISO: "%H:%i:%s", EUR: "%H.%i.%s", INTERNAL: "%H%i%s" },
        DATETIME: { USA: "%Y-%m-%d %H.%i.%s", JIS: "%Y-%m-%d %H:%i:%s", ISO: "%Y-%m-%d %H:%i:%s", EUR: "%Y-%m-%d %H.%i.%s", INTERNAL: "%Y%m%d%H%i%s" },
      };
      return patterns[normalizedType === "TIMESTAMP" ? "DATETIME" : normalizedType]?.[normalizedStyle] ?? null;
    };
    const mysqlTimeMicros = (parts) => {
      const magnitude = ((BigInt(parts.hour) * 60n + BigInt(parts.minute)) * 60n + BigInt(parts.second)) * 1_000_000n + BigInt(parts.microsecond);
      return parts.negative ? -magnitude : magnitude;
    };
    const mysqlTimeFromMicros = (value) => {
      const negative = value < 0n;
      let remaining = negative ? -value : value;
      const microsecond = Number(remaining % 1_000_000n); remaining /= 1_000_000n;
      const second = Number(remaining % 60n); remaining /= 60n;
      const minute = Number(remaining % 60n); remaining /= 60n;
      const hour = Number(remaining);
      return { year: 0, month: 0, day: 0, hour, minute, second, microsecond, negative, hasTime: true, timeOnly: true };
    };
    const mysqlUnitParts = {
      SECOND_MICROSECOND: ["SECOND", "MICROSECOND"], MINUTE_MICROSECOND: ["MINUTE", "SECOND", "MICROSECOND"],
      MINUTE_SECOND: ["MINUTE", "SECOND"], HOUR_MICROSECOND: ["HOUR", "MINUTE", "SECOND", "MICROSECOND"],
      HOUR_SECOND: ["HOUR", "MINUTE", "SECOND"], HOUR_MINUTE: ["HOUR", "MINUTE"],
      DAY_MICROSECOND: ["DAY", "HOUR", "MINUTE", "SECOND", "MICROSECOND"], DAY_SECOND: ["DAY", "HOUR", "MINUTE", "SECOND"],
      DAY_MINUTE: ["DAY", "HOUR", "MINUTE"], DAY_HOUR: ["DAY", "HOUR"], YEAR_MONTH: ["YEAR", "MONTH"],
    };
    const mysqlIntervalMicros = (value, unit) => {
      const text = String(value).trim();
      const normalizedUnit = String(unit).toUpperCase().replace(/^SQL_TSI_/, "");
      if (normalizedUnit === "YEAR") return { months: Number(text) * 12, micros: 0n };
      if (normalizedUnit === "QUARTER") return { months: Number(text) * 3, micros: 0n };
      if (normalizedUnit === "MONTH") return { months: Number(text), micros: 0n };
      const fixedUnitMicros = { WEEK: 604_800_000_000n, DAY: 86_400_000_000n, HOUR: 3_600_000_000n, MINUTE: 60_000_000n, SECOND: 1_000_000n, MICROSECOND: 1n };
      if (fixedUnitMicros[normalizedUnit]) return { months: 0, micros: BigInt(Math.trunc(Number(text) * Number(fixedUnitMicros[normalizedUnit]))) };
      const sequence = mysqlUnitParts[normalizedUnit];
      if (!sequence) return null;
      const negative = text.startsWith("-");
      const unsigned = text.replace(/^[+-]/, "");
      let pieces;
      if (normalizedUnit === "YEAR_MONTH") pieces = unsigned.split(/\D+/);
      else if (sequence[0] === "DAY") pieces = unsigned.trim().split(/\s+/).flatMap((part) => part.split(/\D+/));
      else pieces = unsigned.split(/\D+/);
      pieces = pieces.filter((part) => part.length > 0);
      if (pieces.length > sequence.length) return null;
      while (pieces.length < sequence.length) pieces.unshift("0");
      if (pieces.some((part) => !/^\d+$/.test(part))) return null;
      let months = 0;
      let micros = 0n;
      for (let index = 0; index < sequence.length; index += 1) {
        const amount = BigInt(pieces[index] ?? "0");
        const component = sequence[index];
        if (component === "YEAR") months += Number(amount) * 12;
        else if (component === "MONTH") months += Number(amount);
        else {
          const multiplier = fixedUnitMicros[component];
          if (multiplier) {
            const raw = pieces[index] ?? "0";
            const numericAmount = component === "MICROSECOND" && sequence.at(-1) === "MICROSECOND" ? BigInt(raw.padEnd(6, "0").slice(0, 6)) : amount;
            micros += numericAmount * multiplier;
          }
        }
      }
      return { months: negative ? -months : months, micros: negative ? -micros : micros };
    };
    const mysqlAddMonths = (parts, months) => {
      const monthIndex = parts.year * 12 + parts.month - 1 + months;
      const year = Math.floor(monthIndex / 12);
      const month = ((monthIndex % 12) + 12) % 12 + 1;
      const day = Math.min(parts.day, mysqlDaysInMonth(year, month));
      return { ...parts, year, month, day };
    };
    const mysqlAddInterval = (dateValue, amount, unit, sign = 1) => {
      if (dateValue == null || amount == null || unit == null) return null;
      const parts = mysqlDateParts(dateValue);
      const interval = mysqlIntervalMicros(amount, unit);
      if (!parts || !interval || parts.timeOnly || !mysqlDateValid(parts)) return null;
      let result = mysqlAddMonths(parts, interval.months * sign);
      if (!mysqlDateValid(result)) return null;
      if (interval.micros !== 0n) result = mysqlFromEpochMicros(mysqlEpochMicros(result) + interval.micros * BigInt(sign));
      const normalizedUnit = String(unit).toUpperCase().replace(/^SQL_TSI_/, "");
      const dateOnlyUnit = ["YEAR", "QUARTER", "MONTH", "YEAR_MONTH", "WEEK", "DAY"].includes(normalizedUnit);
      return mysqlDateString(result, parts.hasTime || !dateOnlyUnit);
    };
    const mysqlTimestampDiff = (unit, startValue, endValue) => {
      const start = mysqlDateParts(startValue);
      const end = mysqlDateParts(endValue);
      const normalized = String(unit).toUpperCase().replace(/^SQL_TSI_/, "");
      if (!start || !end || start.timeOnly || end.timeOnly || !mysqlDateValid(start) || !mysqlDateValid(end)) return null;
      const startMicros = mysqlEpochMicros(start);
      const endMicros = mysqlEpochMicros(end);
      if (["YEAR", "QUARTER", "MONTH"].includes(normalized)) {
        const forward = endMicros >= startMicros;
        const earlier = forward ? start : end;
        const later = forward ? end : start;
        let months = (later.year - earlier.year) * 12 + later.month - earlier.month;
        const earlierClock = ((earlier.hour * 60 + earlier.minute) * 60 + earlier.second) * 1_000_000 + earlier.microsecond;
        const laterClock = ((later.hour * 60 + later.minute) * 60 + later.second) * 1_000_000 + later.microsecond;
        if (later.day < earlier.day || (later.day === earlier.day && laterClock < earlierClock)) months -= 1;
        const divisor = normalized === "YEAR" ? 12 : normalized === "QUARTER" ? 3 : 1;
        const result = Math.trunc(months / divisor);
        return mysqlInteger(forward ? result : -result);
      }
      const interval = mysqlIntervalMicros(1, normalized);
      if (!interval || interval.micros === 0n) return null;
      return mysqlInteger((endMicros - startMicros) / interval.micros);
    };
    const mysqlStrToDate = (value, format) => {
      if (value == null || format == null) return null;
      const input = String(value);
      const pattern = String(format);
      const captures = [];
      let source = "^";
      for (let index = 0; index < pattern.length; index += 1) {
        if (pattern[index] !== "%" || index + 1 >= pattern.length) { source += mysqlEscapeRegex(pattern[index]); continue; }
        const code = pattern[++index];
        if (code === "%") { source += "%"; continue; }
        const specs = {
          a: ["[A-Za-z]+", "weekday"], b: ["[A-Za-z]+", "month"], c: ["\\d{1,2}", "month"], D: ["\\d{1,2}(?:st|nd|rd|th)", "day"],
          d: ["\\d{1,2}", "day"], e: ["\\d{1,2}", "day"], f: ["\\d{1,6}", "microsecond"], H: ["\\d{1,3}", "hour"],
          h: ["\\d{1,2}", "hour12"], I: ["\\d{1,2}", "hour12"], i: ["\\d{1,2}", "minute"], j: ["\\d{1,3}", "dayOfYear"],
          k: ["\\d{1,3}", "hour"], l: ["\\d{1,2}", "hour12"], M: ["[A-Za-z]+", "month"], m: ["\\d{1,2}", "month"],
          p: ["AM|PM", "ampm"], S: ["\\d{1,2}", "second"], s: ["\\d{1,2}", "second"], W: ["[A-Za-z]+", "weekday"],
          w: ["\\d", "weekdayNumber"], Y: ["\\d{1,4}", "year"], y: ["\\d{1,2}", "shortYear"], U: ["\\d{1,2}", "week"],
          u: ["\\d{1,2}", "week"], V: ["\\d{1,2}", "week"], v: ["\\d{1,2}", "week"], X: ["\\d{4}", "weekYear"], x: ["\\d{4}", "weekYear"],
        };
        if (code === "r" || code === "T") {
          source += code === "r" ? "(\\d{1,2}:\\d{1,2}:\\d{1,2}(?:\\s*(?:AM|PM))?)" : "(\\d{1,2}:\\d{1,2}:\\d{1,2})";
          captures.push(code === "r" ? "clock12" : "clock24");
        } else if (specs[code]) {
          source += "(" + specs[code][0] + ")";
          captures.push(specs[code][1]);
        } else source += mysqlEscapeRegex(code);
      }
      const match = new RegExp(source, "i").exec(input);
      if (!match) return null;
      const parts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0, microsecond: 0, hasTime: false, timeOnly: false };
      let hasDate = false;
      let hasWeek = false;
      let weekYear;
      let weekNumber;
      let weekday;
      let ampm;
      for (let index = 0; index < captures.length; index += 1) {
        const kind = captures[index];
        const captured = match[index + 1] ?? "";
        const numeric = Number.parseInt(captured, 10);
        if (kind === "year") { parts.year = numeric; hasDate = true; }
        else if (kind === "shortYear") { parts.year = numeric < 70 ? 2000 + numeric : 1900 + numeric; hasDate = true; }
        else if (kind === "month") { parts.month = /^\d/.test(captured) ? numeric : mysqlMonths.findIndex((month) => month.toLowerCase().startsWith(captured.toLowerCase().slice(0, 3))) + 1; hasDate = true; }
        else if (kind === "day") { parts.day = numeric; hasDate = true; }
        else if (kind === "dayOfYear") { parts.day = numeric; hasDate = true; }
        else if (kind === "hour") { parts.hour = numeric; parts.hasTime = true; }
        else if (kind === "hour12") { parts.hour = numeric % 12; parts.hasTime = true; }
        else if (kind === "minute") { parts.minute = numeric; parts.hasTime = true; }
        else if (kind === "second") { parts.second = numeric; parts.hasTime = true; }
        else if (kind === "microsecond") { parts.microsecond = Number(captured.padEnd(6, "0")); parts.hasTime = true; }
        else if (kind === "ampm") ampm = captured.toUpperCase();
        else if (kind === "clock12" || kind === "clock24") {
          const clock = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\s*(AM|PM))?$/i.exec(captured);
          if (!clock) return null;
          parts.hour = Number(clock[1]); parts.minute = Number(clock[2]); parts.second = Number(clock[3]); parts.hasTime = true;
          if (kind === "clock12") ampm = (clock[4] ?? "").toUpperCase();
        } else if (kind === "week") { weekNumber = numeric; hasWeek = true; }
        else if (kind === "weekYear") { weekYear = numeric; hasWeek = true; }
        else if (kind === "weekdayNumber") weekday = numeric;
        else if (kind === "weekday") weekday = mysqlWeekdays.findIndex((name) => name.toLowerCase().startsWith(captured.toLowerCase().slice(0, 3)));
      }
      if (ampm === "PM" && parts.hour < 12) parts.hour += 12;
      if (ampm === "AM" && parts.hour === 12) parts.hour = 0;
      if (weekday === -1) return null;
      if (hasWeek && (weekYear !== undefined || parts.year > 0) && weekNumber !== undefined && weekday !== undefined) {
        const formatText = pattern;
        const mode = /%V|%X/.test(formatText) ? 2 : /%v|%x/.test(formatText) ? 3 : /%U/.test(formatText) ? 0 : 1;
        const selectedWeekYear = weekYear ?? parts.year;
        const start = mysqlWeekStart(selectedWeekYear, mode) + (weekNumber - 1) * 7;
        const firstDay = (mode & 1) === 1 ? 1 : 0;
        const targetDay = mode & 1 ? (weekday === 0 ? 6 : weekday - 1) : weekday;
        const ordinal = start + ((targetDay - firstDay + 7) % 7);
        const date = new Date(ordinal * 86_400_000);
        parts.year = date.getUTCFullYear(); parts.month = date.getUTCMonth() + 1; parts.day = date.getUTCDate(); hasDate = true;
      } else if (captures.includes("dayOfYear") && parts.day > 0 && parts.year > 0) {
        const date = new Date(0);
        date.setUTCFullYear(parts.year, 0, parts.day);
        date.setUTCHours(0, 0, 0, 0);
        parts.month = date.getUTCMonth() + 1; parts.day = date.getUTCDate();
      }
      if (parts.hasTime && (parts.hour > 23 || parts.minute > 59 || parts.second > 59)) return null;
      if (hasDate && !mysqlDatePartsValid(parts)) return null;
      if (!hasDate && parts.hasTime) { parts.timeOnly = true; return mysqlTimeString(parts); }
      if (!hasDate) return "0000-00-00";
      return mysqlDateString(parts, parts.hasTime);
    };
    const mysqlExtract = (unit, value) => {
      const parts = mysqlDateParts(value);
      const normalized = String(unit).toUpperCase().replace(/^SQL_TSI_/, "");
      if (!parts || (!parts.timeOnly && !mysqlDateValid(parts, true))) return null;
      if (normalized === "YEAR") return parts.year;
      if (normalized === "QUARTER") return Math.ceil(parts.month / 3);
      if (normalized === "MONTH") return parts.month;
      if (normalized === "WEEK") return mysqlWeekInfo(parts, 0).week;
      if (normalized === "DAY") return parts.day;
      if (normalized === "HOUR") return parts.hour;
      if (normalized === "MINUTE") return parts.minute;
      if (normalized === "SECOND") return parts.second;
      if (normalized === "MICROSECOND") return parts.microsecond;
      const values = {
        YEAR_MONTH: parts.year * 100 + parts.month, DAY_HOUR: parts.day * 100 + parts.hour,
        DAY_MINUTE: parts.day * 10000 + parts.hour * 100 + parts.minute,
        DAY_SECOND: parts.day * 1_000_000 + parts.hour * 10_000 + parts.minute * 100 + parts.second,
        DAY_MICROSECOND: parts.day * 1_000_000_000_000 + parts.hour * 10_000_000_000 + parts.minute * 100_000_000 + parts.second * 1_000_000 + parts.microsecond,
        HOUR_MINUTE: parts.hour * 100 + parts.minute, HOUR_SECOND: parts.hour * 10_000 + parts.minute * 100 + parts.second,
        HOUR_MICROSECOND: parts.hour * 10_000_000_000 + parts.minute * 100_000_000 + parts.second * 1_000_000 + parts.microsecond,
        MINUTE_SECOND: parts.minute * 100 + parts.second,
        MINUTE_MICROSECOND: parts.minute * 100_000_000 + parts.second * 1_000_000 + parts.microsecond,
        SECOND_MICROSECOND: parts.second * 1_000_000 + parts.microsecond,
      };
      return values[normalized] ?? null;
    };
`;

const sqlWorkerSource = `
(async () => {
  const { parentPort, workerData } = await import("node:worker_threads");
  let database;
  const identifier = (value) => "\\\"" + String(value).replaceAll("\\\"", "\\\"\\\"") + "\\\"";

  try {
    const imported = await import(workerData.sqliteModuleUrl);
    const Database = imported.default;
    database = new Database(":memory:");
    database.pragma("trusted_schema = OFF");
    for (const table of workerData.tables) {
      const definition = table.columns.map((column) => {
        const affinity = column.type === "number" ? "REAL" : column.type === "boolean" ? "INTEGER" : column.type === "time" ? "TIMESTAMP" : column.type === "any" ? "" : "TEXT";
        return identifier(column.name) + (affinity ? " " + affinity : "");
      }).join(", ");
      database.exec("CREATE TABLE " + identifier(table.name) + " (" + definition + ")");
      if (table.rows.length > 0 && table.columns.length > 0) {
        const placeholders = table.columns.map(() => "?").join(", ");
        const insert = database.prepare("INSERT INTO " + identifier(table.name) + " VALUES (" + placeholders + ")");
        const insertMany = database.transaction((rows) => {
          for (const row of rows) insert.run(...row);
        });
        insertMany(table.rows);
      }
    }

    const jsonIsObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    const parseJsonDocument = (value) => {
      try {
        return JSON.parse(String(value));
      } catch {
        throw new Error("JSON function received an invalid JSON document");
      }
    };
    const parseJsonTableDocument = (value) => {
      try {
        return JSON.parse(String(value), (key, parsed, context) => {
          if (typeof parsed === "number" && Number.isInteger(parsed) && !Number.isSafeInteger(parsed) && typeof context?.source === "string" && /^-?\\d+$/.test(context.source)) {
            return BigInt(context.source);
          }
          return parsed;
        });
      } catch {
        throw new Error("JSON_TABLE received an invalid JSON document");
      }
    };
    ${sqlDateHelperSource}
    const canonicalJsonValue = (value) => {
      if (Array.isArray(value)) return value.map(canonicalJsonValue);
      if (!jsonIsObject(value)) return value;
      const output = Object.create(null);
      for (const key of Object.keys(value).sort((left, right) => left.length - right.length || Buffer.compare(Buffer.from(left), Buffer.from(right)))) {
        output[key] = canonicalJsonValue(value[key]);
      }
      return output;
    };
    const stringifyJson = (value) => {
      const serialize = (next) => {
        if (typeof next === "bigint") return next.toString();
        if (Array.isArray(next)) return "[" + next.map(serialize).join(",") + "]";
        if (jsonIsObject(next)) return "{" + Object.keys(next).map((key) => JSON.stringify(key) + ":" + serialize(next[key])).join(",") + "}";
        const encoded = JSON.stringify(next);
        return encoded === undefined ? "null" : encoded;
      };
      return serialize(canonicalJsonValue(value));
    };
    const isJsonPathIdentifier = (value) => {
      const characters = [...String(value)];
      if (characters.length === 0) return false;
      const isStart = (character) => character === "_" || character === "$" || /^\\p{ID_Start}$/u.test(character);
      const isContinue = (character) => character === "_" || character === "$" || character === String.fromCharCode(0x200c) || character === String.fromCharCode(0x200d) || /^\\p{ID_Continue}$/u.test(character);
      return isStart(characters[0]) && characters.slice(1).every(isContinue);
    };
    const parseArraySelector = (value) => {
      const text = String(value).trim();
      if (/^[0-9]+$/.test(text)) return { type: "index", value: Number(text) };
      const last = /^last(?:\\s*-\\s*([0-9]+))?$/i.exec(text);
      if (last) return { type: "last", value: last[1] === undefined ? 0 : Number(last[1]) };
      throw new Error("JSON path contains an invalid array selector");
    };
    const resolveArraySelector = (selector, length) => selector.type === "last" ? length - 1 - selector.value : selector.value;
    const parseJsonPath = (pathValue) => {
      const path = String(pathValue);
      if (!path.startsWith("$")) throw new Error("JSON path must begin with '$'");
      const tokens = [];
      let index = 1;
      while (index < path.length) {
        if (path.startsWith("**", index)) {
          tokens.push({ type: "recursive" });
          index += 2;
          continue;
        }
        if (path[index] === ".") {
          index += 1;
          if (path.startsWith("**", index)) {
            tokens.push({ type: "recursive" });
            index += 2;
            continue;
          }
          if (path[index] === "*") {
            tokens.push({ type: "wildcard" });
            index += 1;
            continue;
          }
          if (path[index] === '"') {
            const start = index;
            index += 1;
            while (index < path.length) {
              if (path[index] === "\\\\") {
                index += 2;
              } else if (path[index] === '"') {
                break;
              } else {
                index += 1;
              }
            }
            if (path[index] !== '"') throw new Error("JSON path contains an invalid quoted member");
            tokens.push({ type: "key", value: JSON.parse(path.slice(start, index + 1)) });
            index += 1;
            continue;
          }
          const start = index;
          while (index < path.length && path[index] !== "." && path[index] !== "[") {
            if (path.startsWith("**", index)) break;
            if (path[index] === "*" || /\\s/.test(path[index])) throw new Error("JSON path contains an invalid member name");
            index += 1;
          }
          if (start === index && path.startsWith("**", index)) continue;
          if (start === index) throw new Error("JSON path contains an empty member name");
          const key = path.slice(start, index);
          if (!isJsonPathIdentifier(key)) throw new Error("JSON path contains an invalid unquoted member name");
          tokens.push({ type: "key", value: key });
          continue;
        }
        if (path[index] === "[") {
          index += 1;
          if (path[index] === "*") {
            if (path[index + 1] !== "]") throw new Error("JSON path contains an invalid array wildcard");
            tokens.push({ type: "wildcard" });
            index += 2;
            continue;
          }
          const close = path.indexOf("]", index);
          if (close < 0) throw new Error("JSON path contains an unterminated array index");
          const indexText = path.slice(index, close);
          const range = indexText.split(/\\s+to\\s+/i);
          if (range.length > 1) {
            if (range.length !== 2) throw new Error("JSON path contains an invalid array range");
            const start = parseArraySelector(range[0]);
            const end = parseArraySelector(range[1]);
            if ((start.type === "index" && end.type === "index" && start.value > end.value) || (start.type === "last" && end.type === "last" && start.value < end.value)) {
              throw new Error("JSON path contains a reversed array range");
            }
            tokens.push({ type: "range", start, end });
          } else {
            tokens.push(parseArraySelector(indexText));
          }
          index = close + 1;
          continue;
        }
        throw new Error("JSON path contains an invalid token");
      }
      if (tokens.at(-1)?.type === "recursive") throw new Error("JSON path cannot end with a recursive wildcard");
      return tokens;
    };
    const appendJsonPathKey = (path, key) => isJsonPathIdentifier(key)
      ? path + "." + key
      : path + "." + JSON.stringify(key);
    const selectJsonPath = (document, pathValue) => {
      const tokens = parseJsonPath(pathValue);
      let nodes = [{ value: document, path: "$" }];
      const addDescendants = (node, output) => {
        output.push(node);
        if (Array.isArray(node.value)) {
          node.value.forEach((value, index) => addDescendants({ value, path: node.path + "[" + index + "]" }, output));
        } else if (jsonIsObject(node.value)) {
          for (const [key, value] of Object.entries(node.value)) addDescendants({ value, path: appendJsonPathKey(node.path, key) }, output);
        }
      };
      for (const token of tokens) {
        const next = [];
        for (const node of nodes) {
          if (token.type === "recursive") {
            addDescendants(node, next);
          } else if (token.type === "wildcard") {
            if (Array.isArray(node.value)) {
              node.value.forEach((value, index) => next.push({ value, path: node.path + "[" + index + "]" }));
            } else if (jsonIsObject(node.value)) {
              for (const [key, value] of Object.entries(node.value)) next.push({ value, path: appendJsonPathKey(node.path, key) });
            }
          } else if (token.type === "key" && jsonIsObject(node.value) && Object.prototype.hasOwnProperty.call(node.value, token.value)) {
            next.push({ value: node.value[token.value], path: appendJsonPathKey(node.path, token.value) });
          } else if ((token.type === "index" || token.type === "last") && Array.isArray(node.value)) {
            const selectedIndex = resolveArraySelector(token, node.value.length);
            if (selectedIndex >= 0 && selectedIndex < node.value.length) {
              next.push({ value: node.value[selectedIndex], path: node.path + "[" + selectedIndex + "]" });
            }
          } else if ((token.type === "index" && token.value === 0) || (token.type === "last" && token.value === 0)) {
            next.push(node);
          } else if (token.type === "range" && Array.isArray(node.value)) {
            const firstIndex = resolveArraySelector(token.start, node.value.length);
            const finalIndex = resolveArraySelector(token.end, node.value.length);
            for (let selectedIndex = Math.max(0, firstIndex); selectedIndex <= Math.min(finalIndex, node.value.length - 1); selectedIndex += 1) {
              next.push({ value: node.value[selectedIndex], path: node.path + "[" + selectedIndex + "]" });
            }
          } else if (token.type === "range" && !Array.isArray(node.value)) {
            if (resolveArraySelector(token.start, 1) <= 0 && resolveArraySelector(token.end, 1) >= 0) next.push(node);
          }
        }
        nodes = next;
      }
      return nodes;
    };
    const jsonDeepEqual = (left, right) => {
      if (left === right) return true;
      if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => jsonDeepEqual(value, right[index]));
      if (jsonIsObject(left) && jsonIsObject(right)) {
        const leftKeys = Object.keys(left);
        const rightKeys = Object.keys(right);
        return leftKeys.length === rightKeys.length && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && jsonDeepEqual(left[key], right[key]));
      }
      return false;
    };
    const jsonContainsValue = (target, candidate) => {
      if (jsonDeepEqual(target, candidate)) return true;
      if (Array.isArray(target)) {
        return Array.isArray(candidate)
          ? candidate.every((item) => target.some((targetItem) => jsonContainsValue(targetItem, item)))
          : target.some((item) => jsonContainsValue(item, candidate));
      }
      if (jsonIsObject(target) && jsonIsObject(candidate)) {
        return Object.entries(candidate).every(([key, value]) => Object.prototype.hasOwnProperty.call(target, key) && jsonContainsValue(target[key], value));
      }
      return false;
    };
    const jsonOverlapsValue = (left, right) => {
      if (Array.isArray(left) || Array.isArray(right)) {
        const leftValues = Array.isArray(left) ? left : [left];
        const rightValues = Array.isArray(right) ? right : [right];
        return leftValues.some((leftValue) => rightValues.some((rightValue) => jsonDeepEqual(leftValue, rightValue)));
      }
      if (jsonIsObject(left) && jsonIsObject(right)) {
        return Object.entries(left).some(([key, value]) => Object.prototype.hasOwnProperty.call(right, key) && jsonDeepEqual(value, right[key]));
      }
      return jsonDeepEqual(left, right);
    };
    const mergeJsonPatch = (target, patch) => {
      if (!jsonIsObject(patch)) return patch;
      const output = jsonIsObject(target) ? Object.assign(Object.create(null), target) : Object.create(null);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete output[key];
        else output[key] = mergeJsonPatch(output[key], value);
      }
      return output;
    };
    const mergeJsonPreserve = (left, right) => {
      if (jsonIsObject(left) && jsonIsObject(right)) {
        const output = Object.assign(Object.create(null), left);
        for (const [key, value] of Object.entries(right)) {
          output[key] = Object.prototype.hasOwnProperty.call(output, key) ? mergeJsonPreserve(output[key], value) : value;
        }
        return output;
      }
      if (Array.isArray(left) && Array.isArray(right)) return [...left, ...right];
      if (Array.isArray(left)) return [...left, right];
      if (Array.isArray(right)) return [left, ...right];
      return [left, right];
    };
    const jsonDocumentLength = (value) => Array.isArray(value) ? value.length : jsonIsObject(value) ? Object.keys(value).length : 1;
    const jsonDocumentDepth = (value) => {
      if (Array.isArray(value)) {
        let deepest = 0;
        for (const child of value) deepest = Math.max(deepest, jsonDocumentDepth(child));
        return 1 + deepest;
      }
      if (jsonIsObject(value)) {
        let deepest = 0;
        for (const child of Object.values(value)) deepest = Math.max(deepest, jsonDocumentDepth(child));
        return 1 + deepest;
      }
      return 1;
    };
    const requireJsonPath = (value) => {
      const tokens = parseJsonPath(value);
      if (tokens.some((token) => token.type === "wildcard" || token.type === "recursive" || token.type === "range")) {
        throw new Error("JSON path cannot contain wildcards for this function");
      }
      return tokens;
    };
    const jsonValueArgument = (value) => value;
    const escapeJsonLikeRegexCharacter = (character) => ["\\\\", "^", "$", ".", "*", "+", "?", "(", ")", "[", "]", "{", "}", "|"].includes(character) ? "\\\\" + character : character;
    const sqliteInteger = (value) => BigInt(value);
    const jsonLikePattern = (pattern, escapeCharacter) => {
      let source = "^";
      const characters = [...String(pattern)];
      for (let index = 0; index < characters.length; index += 1) {
        const character = characters[index];
        if (escapeCharacter && character === escapeCharacter) {
          const escaped = characters[index + 1];
          if (escaped !== undefined) {
            source += escapeJsonLikeRegexCharacter(escaped);
            index += 1;
          } else {
            source += escapeJsonLikeRegexCharacter(escapeCharacter);
          }
        } else if (character === "%") {
          source += "[\\\\s\\\\S]*";
        } else if (character === "_") {
          source += "[\\\\s\\\\S]";
        } else {
          source += escapeJsonLikeRegexCharacter(character);
        }
      }
      return new RegExp(source + "$");
    };
    const searchJsonStrings = (document, startNodes, pattern, escapeCharacter) => {
      const matcher = jsonLikePattern(pattern, escapeCharacter);
      const matches = [];
      const visit = (node) => {
        if (typeof node.value === "string" && matcher.test(node.value)) matches.push(node.path);
        if (Array.isArray(node.value)) {
          node.value.forEach((value, index) => visit({ value, path: node.path + "[" + index + "]" }));
        } else if (jsonIsObject(node.value)) {
          for (const [key, value] of Object.entries(node.value)) visit({ value, path: appendJsonPathKey(node.path, key) });
        }
      };
      for (const node of startNodes) visit(node);
      return [...new Set(matches)];
    };
    const jsonType = (value) => {
      if (value === null) return "NULL";
      if (Array.isArray(value)) return "ARRAY";
      if (jsonIsObject(value)) return "OBJECT";
      if (typeof value === "boolean") return "BOOLEAN";
      if (typeof value === "number" || typeof value === "bigint") return typeof value === "bigint" || Number.isInteger(value) ? "INTEGER" : "DOUBLE";
      return "STRING";
    };
    const appendJsonValue = (document, tokens, value) => {
      if (tokens.length === 0) return Array.isArray(document) ? [...document, value] : [document, value];
      const [token, ...rest] = tokens;
      if (token.type === "key" && jsonIsObject(document) && Object.prototype.hasOwnProperty.call(document, token.value)) {
        document[token.value] = appendJsonValue(document[token.value], rest, value);
      } else if ((token.type === "index" || token.type === "last") && Array.isArray(document)) {
        const selectedIndex = resolveArraySelector(token, document.length);
        if (selectedIndex >= 0 && selectedIndex < document.length) document[selectedIndex] = appendJsonValue(document[selectedIndex], rest, value);
      } else if ((token.type === "index" && token.value === 0) || (token.type === "last" && token.value === 0)) {
        return appendJsonValue(document, rest, value);
      }
      return document;
    };
    const updateJsonValue = (document, tokens, value, mode) => {
      if (tokens.length === 0) return mode === "insert" ? document : value;
      const [token, ...rest] = tokens;
      if (token.type === "key") {
        if (!jsonIsObject(document)) return document;
        const exists = Object.prototype.hasOwnProperty.call(document, token.value);
        if (rest.length === 0) {
          if ((mode === "insert" && exists) || (mode === "replace" && !exists)) return document;
          document[token.value] = value;
        } else if (exists) {
          document[token.value] = updateJsonValue(document[token.value], rest, value, mode);
        }
        return document;
      }
      if (token.type !== "index" && token.type !== "last") return document;
      if (!Array.isArray(document)) {
        if ((token.type === "index" && token.value === 0) || (token.type === "last" && token.value === 0)) {
          return rest.length === 0 ? mode === "insert" ? document : value : updateJsonValue(document, rest, value, mode);
        }
        if (mode !== "set" && mode !== "insert") return document;
        document = [document];
      }
      const selectedIndex = resolveArraySelector(token, document.length);
      if (selectedIndex < 0) return document;
      if (rest.length === 0) {
        const exists = selectedIndex < document.length;
        if ((mode === "insert" && exists) || (mode === "replace" && !exists)) return document;
        if (exists) document[selectedIndex] = value;
        else document.push(value);
      } else if (selectedIndex < document.length) {
        document[selectedIndex] = updateJsonValue(document[selectedIndex], rest, value, mode);
      }
      return document;
    };
    const insertJsonArrayValue = (document, tokens, value) => {
      if (tokens.length === 0) return document;
      const [token, ...rest] = tokens;
      if (rest.length === 0) {
        if (token.type !== "index" && token.type !== "last") throw new Error("JSON_ARRAY_INSERT path must end with an array index");
        if (Array.isArray(document)) {
          const selectedIndex = resolveArraySelector(token, document.length);
          document.splice(Math.max(0, Math.min(selectedIndex, document.length)), 0, value);
        }
        return document;
      }
      if (token.type === "key" && jsonIsObject(document) && Object.prototype.hasOwnProperty.call(document, token.value)) {
        document[token.value] = insertJsonArrayValue(document[token.value], rest, value);
      } else if ((token.type === "index" || token.type === "last") && Array.isArray(document)) {
        const selectedIndex = resolveArraySelector(token, document.length);
        if (selectedIndex >= 0 && selectedIndex < document.length) document[selectedIndex] = insertJsonArrayValue(document[selectedIndex], rest, value);
      }
      return document;
    };
    const removeJsonValue = (document, tokens) => {
      if (tokens.length === 0) throw new Error("JSON_REMOVE cannot remove the root path");
      const [token, ...rest] = tokens;
      if (rest.length === 0) {
        if (token.type === "key" && jsonIsObject(document)) delete document[token.value];
        else if ((token.type === "index" || token.type === "last") && Array.isArray(document)) {
          const selectedIndex = resolveArraySelector(token, document.length);
          if (selectedIndex >= 0 && selectedIndex < document.length) document.splice(selectedIndex, 1);
        }
        return document;
      }
      if (token.type === "key" && jsonIsObject(document) && Object.prototype.hasOwnProperty.call(document, token.value)) {
        document[token.value] = removeJsonValue(document[token.value], rest);
      } else if ((token.type === "index" || token.type === "last") && Array.isArray(document)) {
        const selectedIndex = resolveArraySelector(token, document.length);
        if (selectedIndex >= 0 && selectedIndex < document.length) document[selectedIndex] = removeJsonValue(document[selectedIndex], rest);
      }
      return document;
    };

    database.function("least", { varargs: true, deterministic: true }, (...values) => {
      if (values.some((value) => value === null)) return null;
      return values.reduce((left, right) => left < right ? left : right);
    });
    database.function("greatest", { varargs: true, deterministic: true }, (...values) => {
      if (values.some((value) => value === null)) return null;
      return values.reduce((left, right) => left > right ? left : right);
    });
    database.function("if", { deterministic: true }, (condition, whenTrue, whenFalse) => {
      if (condition === null) return whenFalse;
      const numeric = typeof condition === "number" ? condition : Number(String(condition).trim());
      return Number.isFinite(numeric) && numeric !== 0 ? whenTrue : whenFalse;
    });
    database.function("concat", { varargs: true, deterministic: true }, (...values) => {
      if (values.some((value) => value === null)) return null;
      return values.map((value) => String(value)).join("");
    });
    const mysqlLatin1ExtendedCharacters = new Set(["€", "‚", "ƒ", "„", "…", "†", "‡", "ˆ", "‰", "Š", "‹", "Œ", "Ž", "‘", "’", "“", "”", "•", "–", "—", "˜", "™", "š", "›", "œ", "ž", "Ÿ"]);
    const mysqlDecimalCast = (value, decimalPlaces) => {
      const text = typeof value === "bigint" ? String(value) : Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
      const matched = /^\\s*([+-]?)(?:(\\d+)(?:\\.(\\d*))?|\\.(\\d+))(?:[eE]([+-]?\\d+))?/.exec(text);
      if (!matched) return 0;
      const sign = matched[1] === "-" ? -1 : 1;
      const whole = matched[2] ?? "0";
      const fraction = matched[3] ?? matched[4] ?? "";
      const exponent = Number(matched[5] ?? 0);
      if (!Number.isFinite(exponent)) return null;
      const coefficientText = (whole + fraction).replace(/^0+/, "") || "0";
      const coefficient = BigInt(coefficientText);
      const power = exponent - fraction.length + decimalPlaces;
      if (power > 100) return null;
      if (power < -100) return 0;
      let scaled;
      if (power >= 0) {
        scaled = coefficient * 10n ** BigInt(power);
      } else {
        const divisor = 10n ** BigInt(-power);
        const quotient = coefficient / divisor;
        const remainder = coefficient % divisor;
        scaled = quotient + (remainder * 2n >= divisor ? 1n : 0n);
      }
      return sign * Number(scaled) / 10 ** decimalPlaces;
    };
    const mysqlConvertCharset = (value, charsetValue) => {
      if (value == null || charsetValue == null) return null;
      const charset = String(charsetValue).toLowerCase();
      const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
      if (charset === "binary") return Buffer.from(text, "utf8");
      if (["utf8mb4", "utf16", "utf16le", "utf32"].includes(charset)) return text;
      if (charset === "utf8" || charset === "utf8mb3") return [...text].map((character) => character.codePointAt(0) <= 0xffff ? character : "?").join("");
      if (charset === "ascii") return [...text].map((character) => character.codePointAt(0) <= 0x7f ? character : "?").join("");
      if (charset === "latin1") {
        return [...text].map((character) => character.codePointAt(0) <= 0xff || mysqlLatin1ExtendedCharacters.has(character) ? character : "?").join("");
      }
      if (charset === "ucs2") return [...text].map((character) => character.codePointAt(0) <= 0xffff ? character : "?").join("");
      throw new Error("CONVERT does not support character set " + String(charsetValue));
    };
    database.function("_grafana_convert_charset", { deterministic: true }, mysqlConvertCharset);
    const mysqlConvertType = (value, typeValue) => {
      if (value == null || typeValue == null) return null;
      const type = String(typeValue).trim().replace(/\\s+/g, " ").toUpperCase();
      const parsed = /^([A-Z]+)(?:\\s+INTEGER)?(?:\\(\\s*(\\d+)(?:\\s*,\\s*(\\d+))?\\s*\\))?(?:\\s+(?:CHARACTER SET\\s+([A-Z][A-Z0-9_]*)|(ASCII)|(UNICODE)))?$/.exec(type);
      if (!parsed) throw new Error("CONVERT received an unsupported type " + String(typeValue));
      const kind = parsed[1];
      const length = parsed[2] === undefined ? undefined : Number(parsed[2]);
      const scale = parsed[3] === undefined ? undefined : Number(parsed[3]);
      const charset = parsed[4] ?? (parsed[5] ? "latin1" : parsed[6] ? "ucs2" : undefined);
      if ((kind === "DATETIME" || kind === "TIME") && length !== undefined && length > 6) throw new Error("CONVERT date and time precision must be between 0 and 6");
      if (kind === "DECIMAL" && ((length !== undefined && length > 65) || (scale !== undefined && (scale > 30 || (length !== undefined && scale > length))))) {
        throw new Error("CONVERT DECIMAL precision or scale is outside MySQL's supported range");
      }
      if (kind === "FLOAT" && length !== undefined && length > 53) throw new Error("CONVERT FLOAT precision must be between 0 and 53");
      const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
      const numeric = () => {
        if (typeof value === "number") return value;
        if (typeof value === "bigint") return Number(value);
        const matched = /^\\s*([+-]?(?:(?:\\d+\\.?\\d*)|(?:\\.\\d+))(?:[eE][+-]?\\d+)?)/.exec(text);
        return matched ? Number(matched[1]) : 0;
      };
      if (kind === "BIT") {
        const width = length ?? 1;
        if (width < 1 || width > 64) throw new Error("JSON_TABLE BIT width must be between 1 and 64");
        const matched = /^\\s*([+-]?\\d+)\\s*$/.exec(text);
        const integer = typeof value === "bigint" ? value
          : typeof value === "boolean" ? BigInt(value ? 1 : 0)
            : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value)
              : matched ? BigInt(matched[1]) : undefined;
        if (integer === undefined || integer < 0n || integer >= 1n << BigInt(width)) {
          throw new Error("JSON_TABLE cannot convert a JSON value to " + String(typeValue));
        }
        const bytes = Buffer.alloc(Math.ceil(width / 8));
        let remaining = integer;
        for (let index = bytes.length - 1; index >= 0; index -= 1) {
          bytes[index] = Number(remaining & 255n);
          remaining >>= 8n;
        }
        return bytes;
      }
      if (kind === "CHAR" || kind === "NCHAR") {
        const converted = charset ? mysqlConvertCharset(value, charset) : kind === "NCHAR" ? mysqlConvertCharset(value, "ucs2") : text;
        if (Buffer.isBuffer(converted)) return converted;
        return length === undefined ? converted : [...converted].slice(0, Math.max(0, length)).join("");
      }
      if (kind === "BINARY" || kind === "VARBINARY") {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(text, "utf8");
        if (length === undefined) return bytes;
        if (kind === "VARBINARY") return bytes.subarray(0, length);
        return bytes.subarray(0, length).length === length ? bytes.subarray(0, length) : Buffer.concat([bytes, Buffer.alloc(Math.max(0, length - bytes.length))]).subarray(0, length);
      }
      if (kind === "SIGNED" || kind === "UNSIGNED") {
        const matched = /^\\s*([+-]?(?:(?:\\d+\\.?\\d*)|(?:\\.\\d+))(?:[eE][+-]?\\d+)?)/.exec(text);
        const source = typeof value === "bigint" ? value : matched && /^[+-]?\\d+$/.test(matched[1])
          ? BigInt(matched[1])
          : Number.isFinite(numeric()) ? BigInt(Math.trunc(numeric())) : 0n;
        if (kind === "SIGNED") {
          const minimum = -9_223_372_036_854_775_808n;
          const maximum = 9_223_372_036_854_775_807n;
          const clamped = source < minimum ? minimum : source > maximum ? maximum : source;
          return sqliteInteger(clamped);
        }
        const unsigned = BigInt.asUintN(64, source);
        return unsigned <= 9_223_372_036_854_775_807n ? sqliteInteger(unsigned) : unsigned.toString();
      }
      if (kind === "DECIMAL") {
        const decimalPlaces = Math.min(30, Math.max(0, scale ?? 0));
        return mysqlDecimalCast(value, decimalPlaces);
      }
      if (kind === "DOUBLE" || kind === "FLOAT" || kind === "REAL") {
        const number = numeric();
        return Number.isFinite(number) ? number : null;
      }
      if (kind === "JSON") {
        if (typeof value === "string" || Buffer.isBuffer(value)) {
          try {
            return JSON.stringify(canonicalJsonValue(JSON.parse(text)));
          } catch {
            throw new Error("CONVERT received invalid JSON");
          }
        }
        if (typeof value === "bigint") return String(value);
        return JSON.stringify(value);
      }
      if (kind === "YEAR") {
        const date = mysqlDateParts(value);
        const yearValue = date && !date.timeOnly ? date.year : Math.round(numeric());
        if (!Number.isFinite(yearValue)) return null;
        if (yearValue === 0) return 0;
        if (yearValue >= 1 && yearValue <= 69) return 2000 + yearValue;
        if (yearValue >= 70 && yearValue <= 99) return 1900 + yearValue;
        return yearValue >= 1901 && yearValue <= 2155 ? yearValue : null;
      }
      if (kind === "DATE" || kind === "DATETIME" || kind === "TIME") {
        const parts = mysqlDateParts(value);
        if (!parts || (!parts.timeOnly && !mysqlDateValid(parts))) return null;
        const precision = Math.min(6, Math.max(0, length ?? 0));
        const quantum = 10 ** (6 - precision);
        const adjusted = { ...parts, microsecond: Math.trunc(parts.microsecond / quantum) * quantum };
        if (kind === "DATE") return parts.timeOnly ? null : mysqlDateString(adjusted, false);
        if (kind === "TIME") return mysqlTimeString({ ...adjusted, timeOnly: true });
        if (parts.timeOnly) return null;
        return mysqlDateString({ ...adjusted, hasTime: true }, true);
      }
      throw new Error("CONVERT received an unsupported type " + String(typeValue));
    };
    database.function("_grafana_convert_type", { deterministic: true }, mysqlConvertType);
    const jsonTableWrapperKey = "__grafana_json_table_internal_row__";
    const jsonTableWrappedRow = (value, typeValue) => {
      if (value == null || String(typeValue).toLowerCase() !== "object") return null;
      const parsed = parseJsonTableDocument(value);
      return jsonIsObject(parsed) && parsed[jsonTableWrapperKey] === true ? parsed : null;
    };
    const jsonTableSourceValue = (value, typeValue) => {
      if (value == null) return null;
      const type = String(typeValue).toLowerCase();
      if (type === "object" || type === "array") return parseJsonTableDocument(value);
      if (type === "null") return null;
      if (type === "true") return true;
      if (type === "false") return false;
      if (type === "integer") return typeof value === "bigint" ? value : Number(value);
      if (type === "real") return Number(value);
      return String(value);
    };
    const jsonTableSourceForBranch = (value, typeValue, expectedBranch) => {
      if (expectedBranch == null) {
        if (typeValue == null) return { matched: true, document: null, empty: true };
        return { matched: true, document: jsonTableSourceValue(value, typeValue) };
      }
      const wrapper = jsonTableWrappedRow(value, typeValue);
      if (!wrapper) return { matched: false, document: null };
      const branch = Number(expectedBranch);
      if (wrapper.branch === -1) return { matched: true, document: null, empty: true };
      if (wrapper.branch !== branch) return { matched: false, document: null };
      return { matched: true, document: wrapper.value, ordinal: wrapper.ordinal };
    };
    const convertJsonTableValue = (value, mysqlTypeValue) => {
      const mysqlType = String(mysqlTypeValue);
      const upperType = mysqlType.toUpperCase();
      const enumSet = /^(ENUM|SET):(.*)$/.exec(mysqlType);
      const baseType = enumSet ? enumSet[1] : upperType.split("(")[0];
      const numericType = ["BIT", "SIGNED", "UNSIGNED", "DECIMAL", "DOUBLE", "FLOAT", "REAL", "YEAR"].includes(baseType);
      let source = value;
      if (numericType && typeof source === "boolean") source = source ? 1 : 0;
      if (numericType && typeof source === "string" && (!source.trim() || !Number.isFinite(Number(source.trim())))) {
        throw new Error("JSON_TABLE cannot convert a nonnumeric JSON value to " + mysqlType);
      }
      if (enumSet) {
        const members = JSON.parse(Buffer.from(enumSet[2], "base64").toString("utf8"));
        if (!Array.isArray(members) || members.some((member) => typeof member !== "string")) {
          throw new Error("JSON_TABLE received an invalid " + enumSet[1] + " type");
        }
        const findMember = (candidate) => members.find((member) => member.toLowerCase() === String(candidate).toLowerCase());
        const numericIndex = (candidate) => {
          if (typeof candidate === "bigint") return candidate;
          if (typeof candidate === "number" && Number.isInteger(candidate)) return BigInt(candidate);
          if (typeof candidate === "boolean") return BigInt(candidate ? 1 : 0);
          if (typeof candidate === "string" && /^[+-]?\\d+$/.test(candidate.trim())) return BigInt(candidate.trim());
          return undefined;
        };
        const numericValue = numericIndex(source);
        if (enumSet[1] === "ENUM") {
          const member = typeof source === "string" ? findMember(source) : undefined;
          if (member !== undefined) return member;
          if (numericValue === 0n) return "";
          if (numericValue !== undefined && numericValue >= 1n && numericValue <= BigInt(members.length)) return members[Number(numericValue) - 1];
          throw new Error("JSON_TABLE cannot convert a JSON value to ENUM");
        }
        if (typeof source === "string") {
          const candidates = source === "" ? [] : source.split(",");
          const selected = new Set();
          let allMembersMatch = true;
          for (const candidate of candidates) {
            const member = findMember(candidate);
            if (member === undefined) {
              allMembersMatch = false;
              break;
            }
            selected.add(member);
          }
          if (allMembersMatch) return members.filter((member) => selected.has(member)).join(",");
        }
        if (numericValue !== undefined && numericValue >= 0n) {
          const maximum = members.length === 64 ? 0xFFFFFFFFFFFFFFFFn : (1n << BigInt(members.length)) - 1n;
          if (numericValue <= maximum) {
            return members.filter((_, index) => (numericValue & (1n << BigInt(index))) !== 0n).join(",");
          }
        }
        throw new Error("JSON_TABLE cannot convert a JSON value to SET");
      }
      const converted = mysqlConvertType(source, mysqlType);
      if (["DATE", "DATETIME", "TIME"].includes(baseType) && converted === null) {
        throw new Error("JSON_TABLE cannot convert an invalid date or time value to " + mysqlType);
      }
      if (numericType && converted === null) throw new Error("JSON_TABLE cannot convert a JSON value to " + mysqlType);
      return converted;
    };
    const jsonTableDefault = (value, mysqlType) => {
      if (value == null) return null;
      const parsed = parseJsonTableDocument(value);
      return parsed === null ? null : String(mysqlType).toUpperCase() === "JSON" ? stringifyJson(parsed) : convertJsonTableValue(parsed, mysqlType);
    };
    const handleJsonTableAction = (action, defaultValue, mysqlType, reason) => {
      if (String(action).toUpperCase() === "ERROR") throw new Error("JSON_TABLE " + reason);
      if (String(action).toUpperCase() === "DEFAULT") return jsonTableDefault(defaultValue, mysqlType);
      return null;
    };
    database.function("_grafana_json_table_rows", { varargs: true, deterministic: true }, (...values) => {
      const [sourceValue, pathValue, sourceType, expectedBranch] = values;
      if (pathValue == null || (sourceValue == null && !(values.length > 2 && sourceType === "null"))) return "[]";
      let document;
      if (expectedBranch != null) {
        const source = jsonTableSourceForBranch(sourceValue, sourceType, expectedBranch);
        if (!source.matched || source.empty) return "[]";
        document = source.document;
      } else if (values.length > 2) {
        if (sourceType == null) return "[]";
        document = jsonTableSourceValue(sourceValue, sourceType);
      } else {
        document = parseJsonTableDocument(sourceValue);
      }
      const nodes = selectJsonPath(document, pathValue);
      return stringifyJson(nodes.map((node) => node.value));
    });
    database.function("_grafana_json_table_siblings", { varargs: true, deterministic: true }, (...values) => {
      const [sourceValue, sourceType, expectedBranch, ...pathValues] = values;
      if (sourceValue == null && sourceType !== "null") return "[]";
      let document;
      if (expectedBranch != null) {
        const source = jsonTableSourceForBranch(sourceValue, sourceType, expectedBranch);
        if (!source.matched || source.empty) return "[]";
        document = source.document;
      } else {
        if (sourceType == null) return "[]";
        document = jsonTableSourceValue(sourceValue, sourceType);
      }
      const rows = [];
      pathValues.forEach((pathValue, branch) => {
        const matches = selectJsonPath(document, pathValue);
        matches.forEach((node, index) => rows.push({ [jsonTableWrapperKey]: true, branch, ordinal: index + 1, value: node.value }));
      });
      if (rows.length === 0) rows.push({ [jsonTableWrapperKey]: true, branch: -1, ordinal: null, value: null });
      return stringifyJson(rows);
    });
    database.function("_grafana_json_table_ordinal", { deterministic: true }, (sourceValue, sourceType, expectedBranch) => {
      const source = jsonTableSourceForBranch(sourceValue, sourceType, expectedBranch);
      return source.matched && source.ordinal != null ? sqliteInteger(source.ordinal) : null;
    });
    database.function("_grafana_json_table_value", { deterministic: true }, (sourceValue, sourceType, pathValue, mysqlTypeValue, onEmpty, emptyDefault, onError, errorDefault, expectedBranch) => {
      const mysqlType = String(mysqlTypeValue);
      const upperMysqlType = mysqlType.toUpperCase();
      let nodes;
      try {
        const source = jsonTableSourceForBranch(sourceValue, sourceType, expectedBranch);
        if (!source.matched) return null;
        if (source.empty) nodes = [];
        else if (source.document === null && sourceType === "null" && expectedBranch == null) nodes = [{ value: null }];
        else nodes = selectJsonPath(source.document, pathValue);
      } catch {
        return handleJsonTableAction(onError, errorDefault, mysqlType, "column encountered an error");
      }
      if (nodes.length === 0) return handleJsonTableAction(onEmpty, emptyDefault, mysqlType, "column has no match for ON EMPTY");
      if (nodes.length !== 1) return handleJsonTableAction(onError, errorDefault, mysqlType, "column matched more than one value");
      const value = nodes[0].value;
      if (value === null) return null;
      try {
        if ((jsonIsObject(value) || Array.isArray(value)) && upperMysqlType !== "JSON") throw new Error("JSON_TABLE scalar columns cannot convert arrays or objects");
        return upperMysqlType === "JSON" ? stringifyJson(value) : convertJsonTableValue(value, mysqlType);
      } catch {
        return handleJsonTableAction(onError, errorDefault, mysqlType, "column could not convert the JSON value");
      }
    });
    database.function("_grafana_json_table_exists", { deterministic: true }, (sourceValue, sourceType, pathValue, onError, errorDefault, expectedBranch) => {
      try {
        const source = jsonTableSourceForBranch(sourceValue, sourceType, expectedBranch);
        if (!source.matched || source.empty) return null;
        const nodes = source.document === null && sourceType === "null" && expectedBranch == null ? [{ value: null }] : selectJsonPath(source.document, pathValue);
        return sqliteInteger(nodes.length > 0 ? 1 : 0);
      } catch {
        return handleJsonTableAction(onError, errorDefault, "SIGNED", "EXISTS PATH encountered an error");
      }
    });
    database.function("quote", { deterministic: true }, (value) => {
      if (value == null) return "NULL";
      const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
      const escaped = [...text].map((character) => {
        const code = character.charCodeAt(0);
        if (code === 92) return String.fromCharCode(92, 92);
        if (code === 39) return String.fromCharCode(92, 39);
        if (code === 0) return String.fromCharCode(92, 48);
        if (code === 26) return String.fromCharCode(92, 90);
        return character;
      }).join("");
      return "'" + escaped + "'";
    });
    database.aggregate("_grafana_mysql_group_concat", {
      start: () => [],
      step: (state, encoded) => {
        if (encoded === null) return state;
        const values = JSON.parse(String(encoded));
        if (!Array.isArray(values) || values.length !== 2) throw new Error("GROUP_CONCAT received invalid aggregate input");
        if (values[0] !== null) state.push([String(values[0]), values[1] === null ? "," : String(values[1])]);
        return state;
      },
      result: (state) => state.length === 0 ? null : state.map((item) => item[0]).join(state[0][1]),
    });
    database.function("reverse", { deterministic: true }, (value) => value == null ? null : [...String(value)].reverse().join(""));
    const mysqlNumber = (value) => {
      if (typeof value !== "string") return Buffer.isBuffer(value) ? mysqlNumber(value.toString("utf8")) : Number(value);
      return Number(/^\\s*([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)/.exec(value)?.[1] ?? 0);
    };
    database.function("_grafana_mod", { deterministic: true }, (dividend, divisor) => {
      if (dividend == null || divisor == null) return null;
      const remainder = mysqlNumber(dividend) % mysqlNumber(divisor);
      if (Number.isNaN(remainder)) return null;
      return Number.isSafeInteger(remainder) ? sqliteInteger(remainder) : remainder;
    });
    const characterCount = (count) => Math.max(0, Math.trunc(Number(count)) || 0);
    database.function("left", { deterministic: true }, (value, count) => value == null || count == null ? null : [...String(value)].slice(0, characterCount(count)).join(""));
    database.function("right", { deterministic: true }, (value, count) => {
      if (value == null || count == null) return null;
      const characters = [...String(value)];
      return characters.slice(Math.max(0, characters.length - characterCount(count))).join("");
    });
    database.function("repeat", { deterministic: true }, (value, count) => value == null || count == null ? null : String(value).repeat(Math.max(0, Math.min(100000, Number(count)))));
    database.function("substring_index", { deterministic: true }, (value, delimiter, count) => {
      if (value == null || delimiter == null || count == null) return null;
      const text = String(value);
      const parts = text.split(String(delimiter));
      const requested = Number(count);
      if (!Number.isFinite(requested) || requested === 0) return "";
      if (requested > 0) return parts.slice(0, requested).join(String(delimiter));
      return parts.slice(requested).join(String(delimiter));
    });
    database.function("locate", { varargs: true, deterministic: true }, (...values) => {
      const [needle, haystack, start = 1] = values;
      if (needle == null || haystack == null || start == null) return null;
      const startPosition = Math.trunc(Number(start));
      if (!Number.isFinite(startPosition)) return null;
      if (startPosition < 1) return 0;
      const suffix = [...String(haystack)].slice(startPosition - 1).join("");
      const index = suffix.indexOf(String(needle));
      return index < 0 ? 0 : startPosition + [...suffix.slice(0, index)].length;
    });
    database.function("char_length", { deterministic: true }, (value) => value == null ? null : [...String(value)].length);
    database.function("lcase", { deterministic: true }, (value) => value == null ? null : String(value).toLowerCase());
    database.function("ucase", { deterministic: true }, (value) => value == null ? null : String(value).toUpperCase());
    database.function("mid", { varargs: true, deterministic: true }, (value, position, length) => {
      if (value == null || position == null) return null;
      const characters = [...String(value)];
      const requested = Number(position);
      const start = requested > 0 ? requested - 1 : requested < 0 ? characters.length + requested : characters.length;
      if (!Number.isFinite(start)) return "";
      const count = length == null ? undefined : Number(length);
      if (count !== undefined && (!Number.isFinite(count) || count < 0)) return "";
      return characters.slice(Math.max(0, start), count === undefined ? undefined : Math.max(0, start) + count).join("");
    });
    database.function("ascii", { deterministic: true }, (value) => value == null ? null : Buffer.from(String(value), "utf8")[0] ?? 0);
    database.function("ord", { deterministic: true }, (value) => {
      if (value == null) return null;
      const first = [...String(value)][0];
      if (first === undefined) return 0;
      return Buffer.from(first, "utf8").reduce((number, byte) => number * 256 + byte, 0);
    });
    database.function("elt", { varargs: true, deterministic: true }, (index, ...values) => {
      if (index == null) return null;
      const selected = Number(index);
      const value = Number.isInteger(selected) && selected > 0 ? values[selected - 1] : undefined;
      return value == null ? null : String(value);
    });
    database.function("from_base64", { deterministic: true }, (value) => {
      if (value == null) return null;
      const encoded = String(value).replace(/[\\s]/g, "");
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
      return Buffer.from(encoded, "base64").toString("utf8");
    });
    database.function("cot", { deterministic: true }, (value) => {
      if (value == null) return null;
      const tangent = Math.tan(Number(value));
      if (tangent === 0) throw new Error("COT result is out of range");
      return 1 / tangent;
    });
    database.function("atan", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 1 || values.length > 2 || values.some((value) => value == null)) return null;
      return values.length === 1 ? Math.atan(Number(values[0])) : Math.atan2(Number(values[0]), Number(values[1]));
    });
    database.function("log", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 1 || values.length > 2 || values.some((value) => value == null)) return null;
      const base = values.length === 1 ? Math.E : Number(values[0]);
      const number = Number(values.length === 1 ? values[0] : values[1]);
      if (base <= 0 || base === 1 || number <= 0) return null;
      return Math.log(number) / Math.log(base);
    });
    database.function("truncate", { deterministic: true }, (value, decimalPlaces) => {
      if (value == null || decimalPlaces == null) return null;
      const number = Number(value);
      const digits = Math.max(-30, Math.min(30, Math.trunc(Number(decimalPlaces))));
      if (!Number.isFinite(number) || !Number.isFinite(digits)) return null;
      if (digits >= 0) {
        const factor = 10 ** digits;
        return Math.trunc(number * factor) / factor;
      }
      const factor = 10 ** -digits;
      return Math.trunc(number / factor) * factor;
    });
    database.function("conv", { deterministic: true }, (value, fromBaseValue, toBaseValue) => {
      if (value == null || fromBaseValue == null || toBaseValue == null) return null;
      const signed = Number(fromBaseValue) < 0 || Number(toBaseValue) < 0;
      const fromBase = Math.abs(Math.trunc(Number(fromBaseValue)));
      const toBase = Math.abs(Math.trunc(Number(toBaseValue)));
      if (!Number.isInteger(fromBase) || !Number.isInteger(toBase) || fromBase < 2 || fromBase > 36 || toBase < 2 || toBase > 36) return null;
      const source = String(value).trim().toUpperCase();
      const parsed = /^([+-]?)([0-9A-Z]+)/.exec(source);
      if (!parsed) return null;
      const sign = parsed[1] === "-" ? -1n : 1n;
      let magnitude = 0n;
      for (const character of parsed[2]) {
        const digit = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".indexOf(character);
        if (digit < 0 || digit >= fromBase) return null;
        magnitude = magnitude * BigInt(fromBase) + BigInt(digit);
      }
      const converted = signed ? BigInt.asIntN(64, sign * magnitude) : BigInt.asUintN(64, sign * magnitude);
      const negative = converted < 0n;
      let remaining = negative ? -converted : converted;
      let result = "";
      do {
        const digit = Number(remaining % BigInt(toBase));
        result = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[digit] + result;
        remaining /= BigInt(toBase);
      } while (remaining > 0n);
      return negative ? "-" + result : result;
    });
    const mysqlRandMaximum = 0x3FFFFFFF;
    const mysqlRandStreams = new Map();
    const mysqlRandState = (value) => {
      const numericSeed = value == null ? 0 : Number(value);
      const seed = Number.isFinite(numericSeed) ? Math.trunc(numericSeed) >>> 0 : 0;
      return {
        seed1: ((Math.imul(seed, 0x10001) + 55555555) >>> 0) % mysqlRandMaximum,
        seed2: (Math.imul(seed, 0x10000001) >>> 0) % mysqlRandMaximum,
      };
    };
    const mysqlNextRand = (state) => {
      state.seed1 = (state.seed1 * 3 + state.seed2) % mysqlRandMaximum;
      state.seed2 = (state.seed1 + state.seed2 + 33) % mysqlRandMaximum;
      return state.seed1 / mysqlRandMaximum;
    };
    database.function("rand", { varargs: true }, (...values) => {
      if (values.length === 0) return Math.random();
      if (values.length !== 1) return null;
      return mysqlNextRand(mysqlRandState(values[0]));
    });
    database.function("_grafana_mysql_rand", (seed, callSite, constant) => {
      if (!constant) return mysqlNextRand(mysqlRandState(seed));
      const key = Number(callSite);
      let state = mysqlRandStreams.get(key);
      if (state === undefined) {
        state = mysqlRandState(seed);
        mysqlRandStreams.set(key, state);
      }
      return mysqlNextRand(state);
    });
    database.function("format", { varargs: true, deterministic: true }, (value, decimalPlaces, localeValue) => {
      if (value == null || decimalPlaces == null) return null;
      const number = Number(value);
      const decimals = Math.max(0, Math.min(30, Math.trunc(Number(decimalPlaces))));
      if (!Number.isFinite(number) || !Number.isFinite(decimals)) return null;
      const locale = localeValue == null ? "en-US" : String(localeValue).replaceAll("_", "-");
      try {
        return new Intl.NumberFormat(locale, {
          useGrouping: true,
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals,
        }).format(number);
      } catch {
        return null;
      }
    });
    const compileRe2Pattern = (pattern, matchType = "") => {
      let source = String(pattern);
      let flags = "u";
      const inlineFlags = /^\\(\\?([ims]+)\\)/.exec(source);
      if (inlineFlags) {
        for (const flag of inlineFlags[1]) {
          if (!flags.includes(flag)) flags += flag;
        }
        source = source.slice(inlineFlags[0].length);
      }
      for (const flag of String(matchType ?? "").toLowerCase()) {
        if (flag === "i") {
          if (!flags.includes("i")) flags += "i";
        } else if (flag === "c") {
          flags = flags.replace("i", "");
        } else if (flag === "m" || flag === "n") {
          if (!flags.includes(flag === "m" ? "m" : "s")) flags += flag === "m" ? "m" : "s";
        } else if (flag !== "u") {
          throw new Error("SQL regular expression match type contains unsupported flag " + flag);
        }
      }
      for (let index = 0; index < source.length; index += 1) {
        if (source[index] === "\\\\") {
          const escaped = source[index + 1];
          if ((escaped !== undefined && /[1-9]/.test(escaped)) || (escaped === "k" && source[index + 2] === "<")) {
            throw new Error("SQL regular expressions use RE2 syntax and do not support backreferences");
          }
          index += 1;
        } else if (source.startsWith("(?=", index) || source.startsWith("(?!", index) || source.startsWith("(?<=", index) || source.startsWith("(?<!", index)) {
          throw new Error("SQL regular expressions use RE2 syntax and do not support lookaround");
        }
      }
      source = source.replaceAll("(?P<", "(?<");
      return new RegExp(source, flags);
    };
    const regexpMatches = (value, pattern, position = 1, occurrence = 1, matchType = "") => {
      if (value == null || pattern == null || position == null || occurrence == null) return null;
      const characters = [...String(value)];
      const start = Number(position);
      const selectedOccurrence = Number(occurrence);
      if (!Number.isInteger(start) || start < 1 || !Number.isInteger(selectedOccurrence) || selectedOccurrence < 1) return null;
      const prefix = characters.slice(0, start - 1).join("");
      const suffix = characters.slice(start - 1).join("");
      const regex = compileRe2Pattern(pattern, matchType);
      const matches = [...suffix.matchAll(new RegExp(regex.source, regex.flags + "g"))];
      const match = matches[selectedOccurrence - 1];
      return match ? { prefix, suffix, match, regex } : null;
    };
    database.function("regexp", { deterministic: true }, (pattern, value) => {
      if (pattern == null || value == null) return null;
      return compileRe2Pattern(pattern).test(String(value)) ? 1 : 0;
    });
    database.function("regexp_like", { varargs: true, deterministic: true }, (value, pattern, matchType) => {
      if (value == null || pattern == null || matchType === null) return null;
      return compileRe2Pattern(pattern, matchType).test(String(value)) ? 1 : 0;
    });
    database.function("regexp_substr", { varargs: true, deterministic: true }, (value, pattern, position, occurrence, matchType) => {
      if (value == null || pattern == null || position === null || occurrence === null || matchType === null) return null;
      const result = regexpMatches(value, pattern, position ?? 1, occurrence ?? 1, matchType ?? "");
      return result?.match[0] ?? null;
    });
    database.function("regexp_instr", { varargs: true, deterministic: true }, (value, pattern, position, occurrence, returnOption, matchType) => {
      if (value == null || pattern == null || position === null || occurrence === null || returnOption === null || matchType === null) return null;
      const selectedReturnOption = Number(returnOption ?? 0);
      if (selectedReturnOption !== 0 && selectedReturnOption !== 1) return null;
      const result = regexpMatches(value, pattern, position ?? 1, occurrence ?? 1, matchType ?? "");
      if (!result) return 0;
      const beforeMatch = [...result.suffix.slice(0, result.match.index)].length;
      const matchLength = [...result.match[0]].length;
      return Number(position ?? 1) + beforeMatch + (selectedReturnOption === 1 ? matchLength : 0);
    });
    database.function("regexp_replace", { varargs: true, deterministic: true }, (value, pattern, replacement, position, occurrence, matchType) => {
      if (value == null || pattern == null || replacement == null || position === null || occurrence === null || matchType === null) return null;
      const requestedPosition = Number(position ?? 1);
      const requestedOccurrence = Number(occurrence ?? 0);
      if (!Number.isInteger(requestedPosition) || requestedPosition < 1 || !Number.isInteger(requestedOccurrence) || requestedOccurrence < 0) return null;
      const characters = [...String(value)];
      const prefix = characters.slice(0, requestedPosition - 1).join("");
      const suffix = characters.slice(requestedPosition - 1).join("");
      const regex = compileRe2Pattern(pattern, matchType ?? "");
      if (requestedOccurrence === 0) return prefix + suffix.replace(new RegExp(regex.source, regex.flags + "g"), String(replacement));
      const matches = [...suffix.matchAll(new RegExp(regex.source, regex.flags + "g"))];
      const selected = matches[requestedOccurrence - 1];
      if (!selected) return String(value);
      return prefix + suffix.slice(0, selected.index) + suffix.slice(selected.index).replace(regex, String(replacement));
    });

    database.function("str_to_date", { deterministic: true }, mysqlStrToDate);
    database.function("date_format", { deterministic: true }, mysqlFormatDate);
    database.function("time_format", { deterministic: true }, (value, format) => {
      if (value == null || format == null) return null;
      const allowed = new Set(["H", "h", "I", "k", "l", "i", "r", "S", "s", "T", "f", "p", "%"]);
      const text = String(format);
      for (let index = 0; index < text.length; index += 1) {
        if (text[index] === "%" && index + 1 < text.length && !allowed.has(text[++index])) return null;
      }
      return mysqlFormatDate(value, format, true);
    });
    database.function("get_format", { deterministic: true }, mysqlGetFormat);
    database.function("_grafana_extract", { deterministic: true }, (unit, value) => mysqlInteger(mysqlExtract(unit, value)));
    database.function("_grafana_date_add", { varargs: true, deterministic: true }, mysqlAddInterval);
    database.function("_grafana_date_add_days", { deterministic: true }, (value, days, sign) => {
      if (value == null || days == null) return null;
      return mysqlAddInterval(value, Math.trunc(Number(days)), "DAY", Number(sign));
    });
    database.function("date_add", { deterministic: true }, (value, interval, unit) => interval == null || unit == null ? null : mysqlAddInterval(value, interval, unit, 1));
    database.function("date_sub", { deterministic: true }, (value, interval, unit) => interval == null || unit == null ? null : mysqlAddInterval(value, interval, unit, -1));
    database.function("adddate", { deterministic: true }, (value, days) => value == null || days == null ? null : mysqlAddInterval(value, Math.trunc(Number(days)), "DAY", 1));
    database.function("subdate", { deterministic: true }, (value, days) => value == null || days == null ? null : mysqlAddInterval(value, Math.trunc(Number(days)), "DAY", -1));
    database.function("year", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts, true) ? mysqlInteger(parts.year) : null;
    });
    database.function("month", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts, true) ? mysqlInteger(parts.month) : null;
    });
    database.function("day", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts, true) ? mysqlInteger(parts.day) : null;
    });
    database.function("dayofmonth", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts, true) ? mysqlInteger(parts.day) : null;
    });
    database.function("weekday", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlInteger((mysqlDayOfWeek(parts) + 6) % 7) : null;
    });
    database.function("dayofweek", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlInteger(mysqlDayOfWeek(parts) + 1) : null;
    });
    database.function("dayofyear", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlInteger(mysqlDayOrdinalInYear(parts)) : null;
    });
    database.function("dayname", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlWeekdays[mysqlDayOfWeek(parts)] : null;
    });
    database.function("monthname", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && parts.month >= 1 && parts.month <= 12 && mysqlDateValid(parts) ? mysqlMonths[parts.month - 1] : null;
    });
    database.function("last_day", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      if (!parts || parts.timeOnly || !mysqlDateValid(parts)) return null;
      return mysqlDateString({ ...parts, day: mysqlDaysInMonth(parts.year, parts.month) }, false);
    });
    database.function("yearweek", { varargs: true, deterministic: true }, (value, mode) => {
      if (mode === null) return null;
      const parts = mysqlDateParts(value);
      if (!parts || parts.timeOnly || !mysqlDateValid(parts)) return null;
      const week = mysqlWeekInfo(parts, mode ?? 0, true);
      return mysqlInteger(week.year * 100 + week.week);
    });
    database.function("week", { varargs: true, deterministic: true }, (value, mode) => {
      if (mode === null) return null;
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlInteger(mysqlWeekInfo(parts, mode ?? 0).week) : null;
    });
    database.function("weekofyear", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlInteger(mysqlWeekInfo(parts, 3).week) : null;
    });
    database.function("quarter", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlInteger(Math.ceil(parts.month / 3)) : null;
    });
    database.function("datediff", { deterministic: true }, (left, right) => {
      const first = mysqlDateParts(left);
      const second = mysqlDateParts(right);
      return first && second && !first.timeOnly && !second.timeOnly && mysqlDateValid(first) && mysqlDateValid(second)
        ? mysqlInteger(mysqlDayOrdinal(first) - mysqlDayOrdinal(second))
        : null;
    });
    database.function("timestampadd", { deterministic: true }, (unit, interval, value) => {
      if (unit == null || interval == null || value == null) return null;
      return mysqlAddInterval(value, Math.trunc(Number(interval)), unit, 1);
    });
    database.function("timestampdiff", { deterministic: true }, (unit, start, end) => unit == null || start == null || end == null ? null : mysqlTimestampDiff(unit, start, end));
    database.function("unix_timestamp", { varargs: true }, (value) => {
      if (value === undefined) return Math.floor(Date.now() / 1000);
      if (value === null) return null;
      const parts = mysqlDateParts(value);
      if (!parts || parts.timeOnly || !mysqlDateValid(parts)) return 0;
      const milliseconds = mysqlUtcMillis(parts);
      if (milliseconds < 1000 || milliseconds > 32_536_771_199_999) return 0;
      const timestamp = Number(mysqlEpochMicros(parts)) / 1_000_000;
      return Number.isInteger(timestamp) ? sqliteInteger(timestamp) : timestamp;
    });
    database.function("from_unixtime", { varargs: true, deterministic: true }, (value, format) => {
      if (value == null || format === null) return null;
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 32_536_771_199.999999) return 0;
      const wholeSeconds = Math.trunc(seconds);
      const fractionalMicros = Math.round((seconds - wholeSeconds) * 1_000_000);
      const micros = BigInt(wholeSeconds) * 1_000_000n + BigInt(fractionalMicros);
      const parts = mysqlFromEpochMicros(micros);
      return format === undefined ? mysqlDateString(parts, true) : mysqlFormatDate(mysqlDateString(parts, true), format);
    });
    database.function("hour", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts ? mysqlInteger(parts.negative ? -parts.hour : parts.hour) : null;
    });
    database.function("minute", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts ? mysqlInteger(parts.negative ? -parts.minute : parts.minute) : null;
    });
    database.function("second", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts ? mysqlInteger(parts.negative ? -parts.second : parts.second) : null;
    });
    database.function("microsecond", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts ? mysqlInteger(parts.negative ? -parts.microsecond : parts.microsecond) : null;
    });
    database.function("time", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      if (!parts) return null;
      return mysqlTimeString(parts.timeOnly ? parts : { ...parts, timeOnly: true, negative: false });
    });
    database.function("time_to_sec", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      const seconds = parts ? Number(mysqlTimeMicros(parts)) / 1_000_000 : null;
      return seconds === null ? null : Number.isSafeInteger(seconds) ? sqliteInteger(seconds) : seconds;
    });
    database.function("sec_to_time", { deterministic: true }, (value) => {
      if (value == null || !Number.isFinite(Number(value))) return null;
      const limit = 838n * 3_600_000_000n + 59n * 60_000_000n + 59n * 1_000_000n + 999_999n;
      const micros = BigInt(Math.round(Number(value) * 1_000_000));
      return mysqlTimeString(mysqlTimeFromMicros(micros > limit ? limit : micros < -limit ? -limit : micros));
    });
    database.function("timediff", { deterministic: true }, (left, right) => {
      const first = mysqlDateParts(left);
      const second = mysqlDateParts(right);
      if (!first || !second || first.timeOnly !== second.timeOnly) return null;
      const difference = first.timeOnly ? mysqlTimeMicros(first) - mysqlTimeMicros(second) : mysqlEpochMicros(first) - mysqlEpochMicros(second);
      const limit = 838n * 3_600_000_000n + 59n * 60_000_000n + 59n * 1_000_000n + 999_999n;
      if (difference > limit || difference < -limit) return null;
      return mysqlTimeString(mysqlTimeFromMicros(difference));
    });
    database.function("to_days", { deterministic: true }, (value) => {
      const parts = mysqlDateParts(value);
      return parts && !parts.timeOnly && mysqlDateValid(parts) ? mysqlInteger(mysqlDayOrdinal(parts) + 719_528) : null;
    });
    database.function("from_days", { deterministic: true }, (value) => {
      if (value == null || !Number.isFinite(Number(value))) return null;
      const date = new Date((Math.trunc(Number(value)) - 719_528) * 86_400_000);
      if (!Number.isFinite(date.getTime())) return null;
      const parts = { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: 0, minute: 0, second: 0, microsecond: 0, hasTime: false, timeOnly: false };
      return mysqlDateValid(parts) ? mysqlDateString(parts, false) : null;
    });

    database.function("json_extract", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 2) throw new Error("JSON_EXTRACT requires a document and at least one path");
      if (values.some((value) => value == null)) return null;
      const document = parseJsonDocument(values[0]);
      const selections = values.slice(1).map((path) => {
        const tokens = parseJsonPath(path);
        return { nodes: selectJsonPath(document, path), canMatchMany: tokens.some((token) => token.type === "wildcard" || token.type === "recursive" || token.type === "range") };
      });
      const matches = selections.flatMap((selection) => selection.nodes.map((node) => node.value));
      if (matches.length === 0) return null;
      if (values.length === 2 && !selections[0].canMatchMany && matches.length === 1) {
        const value = matches[0];
        if (typeof value === "number") return Number.isSafeInteger(value) ? sqliteInteger(value) : value;
        return stringifyJson(value);
      }
      return stringifyJson(matches);
    });
    database.function("json_merge", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 2) throw new Error("JSON_MERGE requires at least two documents");
      if (values.some((value) => value == null)) return null;
      return stringifyJson(values.slice(1).reduce((merged, value) => mergeJsonPreserve(merged, parseJsonDocument(value)), parseJsonDocument(values[0])));
    });
    database.function("json_merge_preserve", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 2) throw new Error("JSON_MERGE_PRESERVE requires at least two documents");
      if (values.some((value) => value == null)) return null;
      return stringifyJson(values.slice(1).reduce((merged, value) => mergeJsonPreserve(merged, parseJsonDocument(value)), parseJsonDocument(values[0])));
    });
    database.function("json_merge_patch", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 2) throw new Error("JSON_MERGE_PATCH requires at least two documents");
      if (values.some((value) => value == null)) return null;
      return stringifyJson(values.slice(1).reduce((merged, value) => mergeJsonPatch(merged, parseJsonDocument(value)), parseJsonDocument(values[0])));
    });
    database.function("json_contains", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 2 || values.length > 3) throw new Error("JSON_CONTAINS requires two documents and an optional path");
      const [targetValue, candidateValue, pathValue] = values;
      if (targetValue == null || candidateValue == null || pathValue === null) return null;
      const target = parseJsonDocument(targetValue);
      const candidate = parseJsonDocument(candidateValue);
      const nodes = pathValue === undefined ? [{ value: target }] : selectJsonPath(target, requireJsonPath(pathValue).length === 0 ? "$" : pathValue);
      if (nodes.length === 0) return null;
      return sqliteInteger(nodes.some((node) => jsonContainsValue(node.value, candidate)) ? 1 : 0);
    });
    database.function("json_contains_path", { varargs: true, deterministic: true }, (documentValue, modeValue, ...paths) => {
      if (documentValue === undefined || modeValue === undefined) throw new Error("JSON_CONTAINS_PATH requires a document and mode");
      if (documentValue == null || modeValue == null || paths.some((path) => path == null)) return null;
      if (paths.length === 0) throw new Error("JSON_CONTAINS_PATH requires at least one path");
      const mode = String(modeValue).toLowerCase();
      if (mode !== "one" && mode !== "all") throw new Error("JSON_CONTAINS_PATH mode must be 'one' or 'all'");
      const document = parseJsonDocument(documentValue);
      const found = paths.map((path) => selectJsonPath(document, path).length > 0);
      return sqliteInteger((mode === "one" ? found.some(Boolean) : found.every(Boolean)) ? 1 : 0);
    });
    database.function("json_overlaps", { deterministic: true }, (leftValue, rightValue) => {
      if (leftValue == null || rightValue == null) return null;
      return sqliteInteger(jsonOverlapsValue(parseJsonDocument(leftValue), parseJsonDocument(rightValue)) ? 1 : 0);
    });
    database.function("json_length", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 1 || values.length > 2) throw new Error("JSON_LENGTH accepts a document and an optional path");
      const [documentValue, pathValue] = values;
      if (documentValue == null || pathValue === null) return null;
      const document = parseJsonDocument(documentValue);
      if (pathValue === undefined) return sqliteInteger(jsonDocumentLength(document));
      const nodes = selectJsonPath(document, requireJsonPath(pathValue).length === 0 ? "$" : pathValue);
      return nodes.length === 0 ? null : sqliteInteger(jsonDocumentLength(nodes[0].value));
    });
    database.function("json_depth", { deterministic: true }, (documentValue) => documentValue == null ? null : sqliteInteger(jsonDocumentDepth(parseJsonDocument(documentValue))));
    database.function("json_keys", { varargs: true, deterministic: true }, (...values) => {
      if (values.length < 1 || values.length > 2) throw new Error("JSON_KEYS accepts a document and an optional path");
      const [documentValue, pathValue] = values;
      if (documentValue == null || pathValue === null) return null;
      const document = parseJsonDocument(documentValue);
      const nodes = pathValue === undefined ? [{ value: document }] : selectJsonPath(document, requireJsonPath(pathValue).length === 0 ? "$" : pathValue);
      if (nodes.length === 0) return null;
      const value = nodes[0].value;
      return jsonIsObject(value) ? stringifyJson(Object.keys(value).sort((left, right) => left.length - right.length || Buffer.compare(Buffer.from(left), Buffer.from(right)))) : null;
    });
    database.function("json_type", { deterministic: true }, (documentValue) => {
      if (documentValue == null) return null;
      if (typeof documentValue === "string") return jsonType(parseJsonDocument(documentValue));
      if (typeof documentValue === "number" || typeof documentValue === "bigint" || typeof documentValue === "boolean") return jsonType(documentValue);
      throw new Error("JSON_TYPE requires a JSON document or a JSON scalar");
    });
    database.function("json_unquote", { deterministic: true }, (value) => {
      if (value == null) return null;
      const text = String(value);
      if (!text.startsWith("\\\"") || !text.endsWith("\\\"")) return text;
      const parsed = parseJsonDocument(text);
      if (typeof parsed !== "string") throw new Error("JSON_UNQUOTE received an invalid JSON string literal");
      return parsed;
    });
    database.function("json_value", { deterministic: true }, (documentValue, pathValue) => {
      if (documentValue == null || pathValue == null) return null;
      const nodes = selectJsonPath(parseJsonDocument(documentValue), requireJsonPath(pathValue).length === 0 ? "$" : pathValue);
      if (nodes.length !== 1 || nodes[0].value === null || typeof nodes[0].value === "object") return null;
      return String(nodes[0].value);
    });
    database.function("json_pretty", { deterministic: true }, (documentValue) => documentValue == null ? null : JSON.stringify(canonicalJsonValue(parseJsonDocument(documentValue)), null, 2));
    database.function("json_array_append", { varargs: true, deterministic: true }, (documentValue, ...pathValues) => {
      if (documentValue === undefined) throw new Error("JSON_ARRAY_APPEND requires a document");
      if (documentValue == null || pathValues.some((value) => value == null)) return null;
      if (pathValues.length === 0 || pathValues.length % 2 !== 0) throw new Error("JSON_ARRAY_APPEND requires path and value pairs");
      let document = parseJsonDocument(documentValue);
      for (let index = 0; index < pathValues.length; index += 2) {
        const tokens = requireJsonPath(pathValues[index]);
        document = appendJsonValue(document, tokens, jsonValueArgument(pathValues[index + 1]));
      }
      return stringifyJson(document);
    });
    const updateJsonDocument = (documentValue, pathValues, mode) => {
      if (documentValue === undefined) throw new Error("JSON modification functions require a document");
      if (documentValue == null) return null;
      if (pathValues.length === 0 || pathValues.length % 2 !== 0) throw new Error("JSON modification functions require path and value pairs");
      if (pathValues.some((value, index) => index % 2 === 0 && value == null)) return null;
      let document = parseJsonDocument(documentValue);
      for (let index = 0; index < pathValues.length; index += 2) {
        const tokens = requireJsonPath(pathValues[index]);
        document = updateJsonValue(document, tokens, jsonValueArgument(pathValues[index + 1]), mode);
      }
      return stringifyJson(document);
    };
    database.function("json_set", { varargs: true, deterministic: true }, (documentValue, ...pathValues) => updateJsonDocument(documentValue, pathValues, "set"));
    database.function("json_insert", { varargs: true, deterministic: true }, (documentValue, ...pathValues) => updateJsonDocument(documentValue, pathValues, "insert"));
    database.function("json_replace", { varargs: true, deterministic: true }, (documentValue, ...pathValues) => updateJsonDocument(documentValue, pathValues, "replace"));
    database.function("json_remove", { varargs: true, deterministic: true }, (documentValue, ...pathValues) => {
      if (documentValue === undefined) throw new Error("JSON_REMOVE requires a document");
      if (documentValue == null || pathValues.some((path) => path == null)) return null;
      if (pathValues.length === 0) throw new Error("JSON_REMOVE requires at least one path");
      let document = parseJsonDocument(documentValue);
      for (const path of pathValues) document = removeJsonValue(document, requireJsonPath(path));
      return stringifyJson(document);
    });
    database.function("json_array_insert", { varargs: true, deterministic: true }, (documentValue, ...pathValues) => {
      if (documentValue === undefined) throw new Error("JSON_ARRAY_INSERT requires a document");
      if (documentValue == null || pathValues.some((value) => value == null)) return null;
      if (pathValues.length === 0 || pathValues.length % 2 !== 0) throw new Error("JSON_ARRAY_INSERT requires path and value pairs");
      let document = parseJsonDocument(documentValue);
      for (let index = 0; index < pathValues.length; index += 2) {
        document = insertJsonArrayValue(document, requireJsonPath(pathValues[index]), jsonValueArgument(pathValues[index + 1]));
      }
      return stringifyJson(document);
    });
    database.function("json_quote", { deterministic: true }, (value) => value == null ? null : JSON.stringify(String(value)));
    database.function("json_search", { varargs: true, deterministic: true }, (documentValue, modeValue, patternValue, escapeValue, ...pathValues) => {
      if (documentValue === undefined || modeValue === undefined || patternValue === undefined) throw new Error("JSON_SEARCH requires a document, mode, and search string");
      if (documentValue == null || modeValue == null || patternValue == null || pathValues.some((path) => path == null)) return null;
      const mode = String(modeValue).toLowerCase();
      if (mode !== "one" && mode !== "all") throw new Error("JSON_SEARCH mode must be 'one' or 'all'");
      const escapeCharacters = escapeValue == null ? [String.fromCharCode(92)] : [...String(escapeValue)];
      if (escapeCharacters.length > 1) throw new Error("JSON_SEARCH escape character must be empty or one character");
      const document = parseJsonDocument(documentValue);
      const startNodes = pathValues.length === 0
        ? [{ value: document, path: "$" }]
        : pathValues.flatMap((path) => selectJsonPath(document, path));
      const matches = searchJsonStrings(document, startNodes, patternValue, escapeCharacters[0] ?? "");
      if (matches.length === 0) return null;
      return mode === "one" || matches.length === 1 ? JSON.stringify(matches[0]) : stringifyJson(matches);
    });
    database.aggregate("json_arrayagg", {
      start: () => [],
      step: (state, value) => { state.push(value === undefined ? null : value); },
      result: (state) => state.length === 0 ? null : stringifyJson(state),
    });
    database.aggregate("json_objectagg", {
      start: () => Object.create(null),
      step: (state, key, value) => {
        if (key == null) throw new Error("JSON_OBJECTAGG key cannot be NULL");
        state[String(key)] = value === undefined ? null : value;
      },
      result: (state) => Object.keys(state).length === 0 ? null : stringifyJson(state),
    });

    const varianceAggregate = (sample) => ({
      start: () => ({ count: 0, mean: 0, sumSquares: 0 }),
      step: (state, next) => {
        if (next == null) return;
        const value = Number(next);
        const count = state.count + 1;
        const delta = value - state.mean;
        const mean = state.mean + delta / count;
        return { count, mean, sumSquares: state.sumSquares + delta * (value - mean) };
      },
      result: (state) => state.count < (sample ? 2 : 1) ? null : state.sumSquares / (sample ? state.count - 1 : state.count),
    });
    for (const name of ["variance", "var_pop"]) database.aggregate(name, varianceAggregate(false));
    for (const name of ["var_samp"]) database.aggregate(name, varianceAggregate(true));
    for (const name of ["stddev", "std", "stddev_pop"]) database.aggregate(name, { ...varianceAggregate(false), result: (state) => state.count < 1 ? null : Math.sqrt(state.sumSquares / state.count) });
    for (const name of ["stddev_samp"]) database.aggregate(name, { ...varianceAggregate(true), result: (state) => state.count < 2 ? null : Math.sqrt(state.sumSquares / (state.count - 1)) });

    database.pragma("query_only = ON");
    const query = workerData.query;
    let leading = query.trimStart();
    while (true) {
      if (leading.startsWith("--")) {
        const newline = leading.indexOf("\\n");
        leading = newline < 0 ? "" : leading.slice(newline + 1).trimStart();
      } else if (leading.startsWith("/*")) {
        const end = leading.indexOf("*/", 2);
        if (end < 0) throw new Error("SQL expression contains an unterminated comment");
        leading = leading.slice(end + 2).trimStart();
      } else {
        break;
      }
    }
    if (!/^(?:select|with)\\b/i.test(leading)) throw new Error("SQL expressions must use a SELECT query");
    if (/\\bsqlite_(?:master|schema|temp_master|temp_schema)\\b|\\bpragma_[a-z0-9_]+\\s*\\(/i.test(query)) {
      throw new Error("SQL expressions cannot inspect SQLite system tables");
    }

    const statement = database.prepare(workerData.query);
    if (!statement.reader || !statement.readonly) throw new Error("SQL expressions must use a read-only SELECT query");
    const columns = statement.columns().map((column) => ({ name: column.name, type: column.type }));
    const rows = [];
    let truncated = false;
    const iterator = statement.raw().iterate();
    for (const row of iterator) {
      if (workerData.maxOutputCells > 0 && rows.length >= Math.floor(workerData.maxOutputCells / columns.length)) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
    parentPort.postMessage({ columns, rows, truncated });
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : "SQL expression failed" });
  } finally {
    if (database?.open) database.close();
    parentPort.close();
  }
})();
`;

function isNumericField(type: string): boolean {
  return ["number", "int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "float32", "float64"].includes(type.toLowerCase());
}

function fieldType(type: string): SqlColumn["type"] {
  const normalized = type.toLowerCase();
  if (isNumericField(normalized)) return "number";
  if (normalized === "time" || normalized === "datetime" || normalized === "timestamp") return "time";
  if (normalized === "boolean" || normalized === "bool") return "boolean";
  if (normalized === "json") return "json";
  if (normalized === "string" || normalized === "enum" || normalized === "traceid" || normalized === "logs") return "string";
  return "any";
}

function uniqueNames(names: string[]): string[] {
  const reserved = new Set(names.map((name) => name.toLowerCase()));
  const seen = new Set<string>();
  const output: string[] = [];
  for (const original of names) {
    let name = original;
    if (seen.has(name.toLowerCase())) {
      for (let suffix = 2; ; suffix += 1) {
        const candidate = `${original}_${suffix}`;
        if (!reserved.has(candidate.toLowerCase())) {
          name = candidate;
          reserved.add(name.toLowerCase());
          break;
        }
      }
    }
    seen.add(name.toLowerCase());
    output.push(name);
  }
  return output;
}

function safeLabelRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

// MySQL's DATETIME text, which is also what the date functions return: queries compare these values as text.
function sqlDateTime(time: Date): string {
  const [date, clock] = time.toISOString().split("T") as [string, string];
  return `${date} ${clock.replace(/(?:\.0*|(\.\d*?)0*)Z$/, "$1")}`;
}

function normalizedSqlValue(value: unknown, type: SqlColumn["type"]): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    if (type === "time") {
      const time = new Date(value);
      return Number.isFinite(time.getTime()) ? sqlDateTime(time) : null;
    }
    return value;
  }
  if (typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? sqlDateTime(value) : null;
  if (typeof value === "string") {
    if (type === "time") {
      const time = Date.parse(value);
      return Number.isFinite(time) ? sqlDateTime(new Date(time)) : value;
    }
    return value;
  }
  if (type === "json") {
    try {
      return JSON.stringify(value) ?? null;
    } catch {
      return null;
    }
  }
  return String(value);
}

function frameToSqlTable(frame: DataFrame, refId: string, maxInputCells: number): FrameSqlTable {
  const rowCount = frameRowCount(frame, refId);
  const fields = frame.schema.fields;
  const types = fields.map((field) => fieldType(field.type));
  const timeIndexes = fields.flatMap((_field, index) => types[index] === "time" ? [index] : []);
  const numericIndexes = fields.flatMap((_field, index) => types[index] === "number" ? [index] : []);
  const dimensionIndexes = fields.flatMap((_field, index) => types[index] !== "number" && types[index] !== "time" ? [index] : []);
  const labelsByValueIndex = new Map(numericIndexes.map((index) => [index, safeLabelRecord(fields[index]?.labels)]));
  const hasFieldLabels = [...labelsByValueIndex.values()].some((labels) => Object.keys(labels).length > 0);
  const needsLongFormat = numericIndexes.length > 0 && (
    hasFieldLabels ||
    (numericIndexes.length > 1 && (timeIndexes.length > 0 || dimensionIndexes.length === 0)) ||
    (numericIndexes.length === 1 && dimensionIndexes.length === 0)
  );

  if (!needsLongFormat) {
    const names = uniqueNames(fields.map((field) => field.name));
    const columns = fields.map((field, index) => ({ name: names[index]!, type: types[index]! }));
    const rows = Array.from({ length: rowCount }, (_unused, rowIndex) => columns.map((_column, columnIndex) => {
      const value = frame.data.values[columnIndex]?.[rowIndex];
      return normalizedSqlValue(value, columns[columnIndex]!.type);
    }));
    return { columns, rows };
  }

  const labelKeys = [...new Set([...labelsByValueIndex.values()].flatMap((labels) => Object.keys(labels).filter((key) => key !== "__name__")))].sort();
  const hasMetricName = numericIndexes.length > 1 || [...labelsByValueIndex.values()].some((labels) => labels.__name__ !== undefined);
  const hasDisplayName = numericIndexes.length > 1;
  const rawColumns = [
    ...timeIndexes.slice(0, 1).map((index) => ({ name: fields[index]!.name, type: "time" as const, sourceIndex: index })),
    ...dimensionIndexes.map((index) => ({ name: fields[index]!.name, type: types[index]!, sourceIndex: index })),
    ...labelKeys.map((key) => ({ name: ["time", "__value__", "__metric_name__", "__display_name__"].includes(key.toLowerCase()) ? `label_${key}` : key, type: "string" as const, labelKey: key })),
    ...(hasMetricName ? [{ name: "__metric_name__", type: "string" as const, generated: "metric" as const }] : []),
    ...(hasDisplayName ? [{ name: "__display_name__", type: "string" as const, generated: "display" as const }] : []),
    { name: "__value__", type: "number" as const, generated: "value" as const },
  ];
  const expandedCells = rowCount * numericIndexes.length * rawColumns.length;
  if (!Number.isSafeInteger(expandedCells) || (maxInputCells > 0 && expandedCells > maxInputCells)) {
    throw new TypeError(`SQL expression exceeded the maximum input cell count (${maxInputCells})`);
  }
  const names = uniqueNames(rawColumns.map((column) => column.name));
  const columns = rawColumns.map((column, index) => ({ name: names[index]!, type: column.type }));
  const rows: unknown[][] = [];
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    for (const valueIndex of numericIndexes) {
      const field = fields[valueIndex]!;
      const fieldLabels = labelsByValueIndex.get(valueIndex) ?? {};
      rows.push(rawColumns.map((column) => {
        if ("sourceIndex" in column) {
          const value = frame.data.values[column.sourceIndex]?.[rowIndex];
          return normalizedSqlValue(value, column.type);
        }
        if ("labelKey" in column) return fieldLabels[column.labelKey] ?? null;
        if (column.generated === "metric") return fieldLabels.__name__ ?? field.name;
        if (column.generated === "display") return field.name;
        const value = frame.data.values[valueIndex]?.[rowIndex];
        return normalizedSqlValue(value, "number");
      }));
    }
  }
  return { columns, rows };
}

function frameRowCount(frame: DataFrame, refId: string): number {
  if (!frame?.schema || !Array.isArray(frame.schema.fields) || !frame.data || !Array.isArray(frame.data.values)) {
    throw new TypeError(`SQL input ${refId} returned an invalid data frame`);
  }
  if (frame.data.values.length !== frame.schema.fields.length) {
    throw new TypeError(`SQL input ${refId} returned mismatched frame fields and values`);
  }
  const rowCount = frame.data.values[0]?.length ?? 0;
  if (frame.data.values.some((column) => !Array.isArray(column) || column.length !== rowCount)) {
    throw new TypeError(`SQL input ${refId} returned columns with different row counts`);
  }
  return rowCount;
}

function mergeFrameTables(refId: string, frames: DataFrame[], maxInputCells: number): SqlTable | undefined {
  if (frames.length === 0) return undefined;
  const tables = frames.map((frame) => frameToSqlTable(frame, refId, maxInputCells));
  const columns: SqlColumn[] = [];
  const columnIndexByName = new Map<string, number>();
  for (const table of tables) {
    for (const column of table.columns) {
      const key = column.name.toLowerCase();
      const existingIndex = columnIndexByName.get(key);
      if (existingIndex === undefined) {
        columnIndexByName.set(key, columns.length);
        columns.push({ ...column });
      } else if (columns[existingIndex]?.type !== column.type) {
        columns[existingIndex]!.type = "any";
      }
    }
  }
  if (columns.length === 0) return undefined;
  const rowCount = tables.reduce((count, table) => count + table.rows.length, 0);
  const mergedCells = rowCount * columns.length;
  if (!Number.isSafeInteger(mergedCells) || (maxInputCells > 0 && mergedCells > maxInputCells)) {
    throw new TypeError(`SQL expression exceeded the maximum input cell count (${maxInputCells})`);
  }
  const rows = tables.flatMap((table) => table.rows.map((row) => {
    const merged = Array<unknown>(columns.length).fill(null);
    for (let index = 0; index < table.columns.length; index += 1) {
      const targetIndex = columnIndexByName.get(table.columns[index]!.name.toLowerCase());
      if (targetIndex !== undefined) merged[targetIndex] = row[index] ?? null;
    }
    return merged;
  }));
  return { name: refId, columns, rows };
}

function buildSqlTables(frameGroups: ReadonlyMap<string, DataFrame[]>, maxInputCells: number): SqlTable[] {
  const tables: SqlTable[] = [];
  let rawInputCells = 0;
  let inputCells = 0;
  for (const [refId, frames] of frameGroups) {
    for (const frame of frames) {
      const rowCount = frameRowCount(frame, refId);
      const rawCells = frame.schema.fields.length * rowCount;
      rawInputCells += rawCells;
      if (!Number.isSafeInteger(rawInputCells) || (maxInputCells > 0 && rawInputCells > maxInputCells)) {
        throw new TypeError(`SQL expression exceeded the maximum input cell count (${maxInputCells})`);
      }
    }
    const table = mergeFrameTables(refId, frames, maxInputCells);
    if (!table) continue;
    inputCells += table.rows.length * table.columns.length;
    if (!Number.isSafeInteger(inputCells) || (maxInputCells > 0 && inputCells > maxInputCells)) {
      throw new TypeError(`SQL expression exceeded the maximum input cell count (${maxInputCells})`);
    }
    if (table.name.toLowerCase().startsWith("sqlite_")) {
      throw new TypeError(`SQL input ${refId} uses a reserved table name`);
    }
    tables.push(table);
  }
  return tables;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
    throw new TypeError("SQL alert values must fit within JavaScript's safe integer range");
  }
  return null;
}

function sqlRowsToSeries(columns: Array<{ name: string; type: string | null }>, rows: unknown[][]): AlertSqlSeries[] {
  if (rows.length === 0) return [];
  const types = columns.map((column, columnIndex) => {
    if (column.type && /^(?:REAL|INTEGER|NUMERIC|FLOAT|DOUBLE|DECIMAL|BIGINT|SMALLINT|TINYINT)/i.test(column.type)) return "number";
    if (column.type && /^(?:TEXT|CHAR|CLOB|VARCHAR|NVARCHAR)/i.test(column.type)) return "string";
    if (column.type) return "unsupported";
    const values = rows.flatMap((row) => row[columnIndex] === null || row[columnIndex] === undefined ? [] : [row[columnIndex]]);
    if (values.length === 0) return "null";
    if (values.every((value) => typeof value === "number" || typeof value === "bigint")) return "number";
    if (values.every((value) => typeof value === "string")) return "string";
    throw new TypeError(`SQL alert column ${column.name} must contain only numeric or string values`);
  });
  const seenColumnNames = new Set<string>();
  for (const column of columns) {
    const key = column.name.toLowerCase();
    if (seenColumnNames.has(key)) throw new TypeError(`SQL alert column ${column.name} is duplicated`);
    seenColumnNames.add(key);
  }
  // SQLite reports no type for a computed column without values, such as AVG over no rows; that is a missing number.
  const valueType = types.includes("number") || !types.includes("null") ? "number" : "null";
  const valueIndexes = types.flatMap((type, index) => type === valueType ? [index] : []);
  if (valueIndexes.length !== 1 && valueType === "number") {
    throw new TypeError("SQL alert expressions must return exactly one numeric column");
  }
  const valueIndex = valueIndexes[0]!;
  const invalidIndexes = types.flatMap((type, index) => type === "unsupported" ? [index] : []);
  if (invalidIndexes.length > 0) {
    throw new TypeError(`SQL alert column ${columns[invalidIndexes[0]!]!.name} must contain a number or string`);
  }
  const labelIndexes = types.flatMap((type, index) => type === "string" ? [index] : []);
  return rows.map((row) => {
    const labels = Object.fromEntries(labelIndexes.flatMap((index) => {
      const value = row[index];
      return typeof value === "string" ? [[columns[index]!.name, value]] : [];
    }));
    return { labels, values: [toNumber(row[valueIndex])] };
  });
}

async function runSqlWorker(query: string, tables: SqlTable[], limits: AlertSqlLimits, signal: AbortSignal): Promise<SqlWorkerResult> {
  const result = await runInSqlProcess<SqlWorkerResult>({
    source: sqlWorkerSource,
    resourceLimits: { maxOldGenerationSizeMb: 128 },
    workerData: {
      query,
      tables,
      maxOutputCells: limits.maxOutputCells,
      sqliteModuleUrl: import.meta.resolve("better-sqlite3"),
    },
  }, limits.timeoutMs, signal);
  if (result.error) throw new TypeError(result.error);
  return result;
}

// Each level is scanned again by the rewrites above, on the main thread.
const maximumSqlNestingDepth = 200;

export async function evaluateAlertingSql(
  query: string,
  frameGroups: ReadonlyMap<string, DataFrame[]>,
  signal: AbortSignal,
  limits: AlertSqlLimits,
): Promise<{ series: AlertSqlSeries[]; warnings: string[] }> {
  if (query.trim().length === 0) throw new TypeError("SQL alert expressions require a query");
  if (limits.maxQueryLength > 0 && query.length > limits.maxQueryLength) {
    throw new TypeError(`SQL expression exceeds the maximum query length (${limits.maxQueryLength})`);
  }
  if (sqlTokens(query).some(({ depth }) => depth > maximumSqlNestingDepth)) {
    throw new TypeError(`SQL expression nests parentheses deeper than ${maximumSqlNestingDepth} levels`);
  }
  const tables = buildSqlTables(frameGroups, limits.maxInputCells);
  let normalizedQuery = normalizeMySqlJsonTable(normalizeMySqlOperators(query, tables), tables);
  normalizedQuery = normalizeMySqlConvertSyntax(normalizedQuery);
  normalizedQuery = normalizeMySqlCastSyntax(normalizedQuery);
  normalizedQuery = normalizeMySqlDateSyntax(normalizedQuery);
  normalizedQuery = normalizeMySqlGroupConcat(normalizedQuery);
  normalizedQuery = normalizeMySqlPosition(normalizedQuery);
  normalizedQuery = normalizeMySqlRand(normalizedQuery);
  let result: SqlWorkerResult;
  try {
    result = await runSqlWorker(normalizedQuery, tables, limits, signal);
  } catch (error) {
    const missingTable = error instanceof Error ? /^no such table: (.+)$/.exec(error.message)?.[1]?.toLowerCase() : undefined;
    // A query without frames has no columns to build a table from, so using it means there is no data.
    if ([...frameGroups.keys()].some((refId) => refId.toLowerCase() === missingTable)) return { series: [], warnings: [] };
    throw error;
  }
  const columns = result.columns ?? [];
  const rows = result.rows ?? [];
  const warnings = result.truncated
    ? [`Query exceeded max output cells (${limits.maxOutputCells}). Only ${rows.length * columns.length} cells returned.`]
    : [];
  return { series: sqlRowsToSeries(columns, rows), warnings };
}
