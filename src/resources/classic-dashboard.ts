import { ResourceStoreError } from "../error-definitions.js";

type JsonRecord = Record<string, unknown>;
const GRAFANA_CLASSIC_SCHEMA_VERSION = 42;

export interface ClassicDashboardDataSource {
  uid: string;
  name: string;
  type: string;
  isDefault: boolean;
}

export interface ClassicDashboardLibraryPanel {
  uid: string;
  panel: Record<string, unknown>;
}

function defaultDatasourceType(dataSources?: readonly ClassicDashboardDataSource[]): string {
  return dataSources?.find((dataSource) => dataSource.isDefault)?.type || dataSources?.[0]?.type || "grafana";
}

function findDashboardDataSource(
  value: string,
  dataSources?: readonly ClassicDashboardDataSource[],
): ClassicDashboardDataSource | undefined {
  if (value === "default") {
    const defaultDataSource = dataSources?.find((dataSource) => dataSource.isDefault);
    if (defaultDataSource) return defaultDataSource;
  }
  const normalizedName = value.toLowerCase();
  return dataSources?.find((dataSource) => dataSource.name.toLowerCase() === normalizedName)
    ?? dataSources?.find((dataSource) => dataSource.uid === value);
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function integerValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : fallback;
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function booleanValue(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function cloneRecord(value: unknown): JsonRecord {
  const record = asRecord(value);
  return record ? structuredClone(record) : {};
}

function stripByteOrderMarks(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\uFEFF/g, "");
  if (Array.isArray(value)) return value.map(stripByteOrderMarks);
  const record = asRecord(value);
  if (record) {
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, stripByteOrderMarks(entry)]));
  }
  return value;
}

const classicPanelProperties = new Set([
  "type",
  "id",
  "pluginVersion",
  "targets",
  "title",
  "description",
  "transparent",
  "datasource",
  "gridPos",
  "links",
  "repeat",
  "repeatDirection",
  "maxPerRow",
  "maxDataPoints",
  "transformations",
  "interval",
  "timeFrom",
  "timeShift",
  "hideTimeOverride",
  "timeCompare",
  "libraryPanel",
  "cacheTimeout",
  "queryCachingTTL",
  "options",
  "fieldConfig",
  "autoMigrateFrom",
]);

function angularPanelMigrationTarget(panelType: string, panel: JsonRecord): string | undefined {
  if (panelType === "graph" || panelType === "graphite") {
    const xaxis = asRecord(panel.xaxis);
    if (xaxis?.mode === "series") {
      return asRecord(panel.legend)?.values === true ? "bargauge" : "barchart";
    }
    return xaxis?.mode === "histogram" ? "histogram" : "timeseries";
  }
  const migrations: Record<string, string> = {
    "table-old": "table",
    singlestat: "stat",
    "grafana-singlestat-panel": "stat",
    "grafana-piechart-panel": "piechart",
    "grafana-worldmap-panel": "geomap",
    "natel-discrete-panel": "state-timeline",
  };
  return migrations[panelType];
}

function originalPanelOptions(panel: JsonRecord): JsonRecord {
  return Object.fromEntries(Object.entries(panel).filter(([key]) => !classicPanelProperties.has(key)));
}

function datasourceParts(
  value: unknown,
  dataSources?: readonly ClassicDashboardDataSource[],
  missingGroup = "grafana",
): { group: string; name?: string } {
  const defaultType = defaultDatasourceType(dataSources);
  if (value === undefined || value === null) return { group: missingGroup };
  if (typeof value === "string") {
    if (!value) return { group: missingGroup };
    if (value.startsWith("$") || value.startsWith("${")) return { group: "", name: value };
    const resolved = findDashboardDataSource(value, dataSources);
    if (!resolved) return { group: "", name: value };
    return {
      group: resolved.type,
      name: resolved.uid,
    };
  }
  const source = asRecord(value);
  if (!source) return { group: missingGroup };
  const rawType = stringValue(source?.type);
  let name = stringValue(source.uid) || stringValue(source.name);
  if (rawType === "datasource" && !name) name = "grafana";
  const isTemplateVariable = name.startsWith("$") || name.startsWith("${");
  const resolved = name && !isTemplateVariable
    ? findDashboardDataSource(name, dataSources)
    : undefined;
  const group = rawType === "-- Grafana --" || rawType === "- Grafana -"
    ? "grafana"
    : rawType || (isTemplateVariable ? "" : resolved?.type || (name ? defaultType : missingGroup));
  return { group, ...((resolved?.uid || name) ? { name: resolved?.uid || name } : {}) };
}

function dataQuery(
  value: unknown,
  fallbackDatasource?: unknown,
  dataSources?: readonly ClassicDashboardDataSource[],
  missingDatasourceGroup = "grafana",
): JsonRecord {
  const existing = asRecord(value);
  if (existing?.kind === "DataQuery" && typeof existing.group === "string" && asRecord(existing.spec)) {
    return structuredClone(existing);
  }
  const query = existing ?? (typeof value === "string" ? { query: value } : {});
  const queryDatasource = query.datasource;
  const queryDatasourceRecord = asRecord(queryDatasource);
  const queryDatasourceIsEmpty = queryDatasourceRecord
    && !stringValue(queryDatasourceRecord.uid)
    && !stringValue(queryDatasourceRecord.name)
    && !stringValue(queryDatasourceRecord.type);
  const datasourceValue = queryDatasource === undefined || queryDatasource === null || queryDatasource === "" || queryDatasourceIsEmpty
    ? fallbackDatasource
    : queryDatasource;
  const datasource = datasourceParts(datasourceValue, dataSources, missingDatasourceGroup);
  const spec = { ...query };
  delete spec.refId;
  delete spec.hide;
  delete spec.datasource;
  return {
    kind: "DataQuery",
    group: datasource.group,
    version: "v0",
    ...(datasource.name ? { datasource: { name: datasource.name } } : {}),
    spec,
  };
}

function variableHide(value: unknown): string {
  if (value === 1) return "hideLabel";
  if (value === 2) return "hideVariable";
  if (typeof value === "string" && ["dontHide", "hideLabel", "hideVariable", "inControlsMenu"].includes(value)) {
    return value;
  }
  return "dontHide";
}

function variableRefresh(value: unknown): string {
  if (value === 1) return "onDashboardLoad";
  if (value === 2) return "onTimeRangeChanged";
  if (typeof value === "string" && ["never", "onDashboardLoad", "onTimeRangeChanged"].includes(value)) {
    return value;
  }
  return "never";
}

const VARIABLE_SORT_ORDER = [
  "disabled",
  "alphabeticalAsc",
  "alphabeticalDesc",
  "numericalAsc",
  "numericalDesc",
  "alphabeticalCaseInsensitiveAsc",
  "alphabeticalCaseInsensitiveDesc",
  "naturalAsc",
  "naturalDesc",
];

function variableSort(value: unknown): string {
  if (typeof value === "number") return VARIABLE_SORT_ORDER[integerValue(value, -1)] ?? "disabled";
  return typeof value === "string" && VARIABLE_SORT_ORDER.includes(value) ? value : "disabled";
}

function legacyVariableSort(value: unknown): number {
  const sort = variableSort(value);
  return Math.max(0, VARIABLE_SORT_ORDER.indexOf(sort));
}

function variableOption(value: unknown): JsonRecord {
  const option = asRecord(value);
  if (option) {
    const text = option.text;
    const rawValue = option.value;
    return {
      text: typeof text === "string" || (Array.isArray(text) && text.every((part) => typeof part === "string"))
        ? text
        : stringValue(rawValue),
      value: typeof rawValue === "string" || (Array.isArray(rawValue) && rawValue.every((part) => typeof part === "string"))
        ? rawValue
        : stringValue(text),
      ...(typeof option.selected === "boolean" ? { selected: option.selected } : {}),
    };
  }
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  return { text, value: text };
}

function variableOptions(value: unknown): JsonRecord[] {
  return asArray(value).map((option) => variableOption(option));
}

function classicVariable(
  value: unknown,
  dataSources?: readonly ClassicDashboardDataSource[],
): JsonRecord | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const type = stringValue(source.type, "query");
  const current = variableOption(source.current);
  const common: JsonRecord = {
    name: stringValue(source.name),
    current,
    hide: variableHide(source.hide),
    skipUrlSync: booleanValue(source.skipUrlSync),
    ...(typeof source.label === "string" ? { label: source.label } : {}),
    ...(typeof source.description === "string" ? { description: source.description } : {}),
  };
  const options = variableOptions(source.options);
  const queryText = stringValue(source.query);
  const sourceRef = datasourceParts(source.datasource, dataSources, defaultDatasourceType(dataSources));
  const refresh = variableRefresh(source.refresh);
  const query = dataQuery(source.query, source.datasource, dataSources, defaultDatasourceType(dataSources));

  if (type === "textbox") {
    return { kind: "TextVariable", spec: { ...common, query: queryText } };
  }
  if (type === "constant") {
    return { kind: "ConstantVariable", spec: { ...common, query: queryText } };
  }
  if (type === "interval") {
    return {
      kind: "IntervalVariable",
      spec: {
        ...common,
        query: queryText,
        current,
        options,
        auto: booleanValue(source.auto),
        auto_min: stringValue(source.auto_min),
        auto_count: integerValue(source.auto_count, 0),
        refresh: "onTimeRangeChanged",
      },
    };
  }
  if (type === "custom") {
    return {
      kind: "CustomVariable",
      spec: {
        ...common,
        query: queryText,
        current,
        options,
        multi: booleanValue(source.multi),
        includeAll: booleanValue(source.includeAll),
        ...(typeof source.allValue === "string" ? { allValue: source.allValue } : {}),
        allowCustomValue: booleanValue(source.allowCustomValue, true),
        ...(source.valuesFormat === "csv" || source.valuesFormat === "json" ? { valuesFormat: source.valuesFormat } : {}),
      },
    };
  }
  if (type === "datasource") {
    return {
      kind: "DatasourceVariable",
      spec: {
        ...common,
        pluginId: queryText || defaultDatasourceType(dataSources),
        refresh,
        regex: stringValue(source.regex),
        options,
        multi: booleanValue(source.multi),
        includeAll: booleanValue(source.includeAll),
        ...(typeof source.allValue === "string" ? { allValue: source.allValue } : {}),
        allowCustomValue: booleanValue(source.allowCustomValue, true),
      },
    };
  }
  if (type === "adhoc") {
    return {
      kind: "AdhocVariable",
      group: sourceRef.group,
      ...(sourceRef.name ? { datasource: { name: sourceRef.name } } : {}),
      spec: {
        ...common,
        baseFilters: asArray(source.baseFilters),
        filters: asArray(source.filters),
        defaultKeys: asArray(source.defaultKeys),
        allowCustomValue: booleanValue(source.allowCustomValue, true),
      },
    };
  }
  if (type === "groupby") {
    return {
      kind: "GroupByVariable",
      group: sourceRef.group,
      ...(asRecord(source.labels) ? { labels: cloneRecord(source.labels) } : {}),
      ...(sourceRef.name ? { datasource: { name: sourceRef.name } } : {}),
      spec: {
        ...common,
        ...(source.defaultValue ? { defaultValue: variableOption(source.defaultValue) } : {}),
        options,
        multi: booleanValue(source.multi),
      },
    };
  }
  if (type === "switch") {
    return {
      kind: "SwitchVariable",
      spec: {
        ...common,
        current: stringValue(source.current, "false"),
        enabledValue: stringValue(source.enabledValue, "true"),
        disabledValue: stringValue(source.disabledValue, "false"),
      },
    };
  }
  if (type === "query") {
    return {
      kind: "QueryVariable",
      spec: {
        ...common,
        query,
        refresh,
        regex: stringValue(source.regex),
        sort: variableSort(source.sort),
        options,
        staticOptions: variableOptions(source.staticOptions),
        ...(source.staticOptionsOrder === "before" || source.staticOptionsOrder === "after" || source.staticOptionsOrder === "sorted"
          ? { staticOptionsOrder: source.staticOptionsOrder }
          : {}),
        ...(source.regexApplyTo === "value" || source.regexApplyTo === "text" ? { regexApplyTo: source.regexApplyTo } : {}),
        multi: booleanValue(source.multi),
        includeAll: booleanValue(source.includeAll),
        ...(typeof source.allValue === "string" ? { allValue: source.allValue } : {}),
        allowCustomValue: booleanValue(source.allowCustomValue, true),
        ...(typeof source.definition === "string" ? { definition: source.definition } : {}),
      },
    };
  }
  return { kind: "TextVariable", spec: { ...common, query: queryText } };
}

function classicLink(value: unknown): JsonRecord | undefined {
  const link = asRecord(value);
  if (!link) return undefined;
  const type = link.type === "dashboards" ? "dashboards" : "link";
  return {
    title: stringValue(link.title),
    type,
    icon: stringValue(link.icon),
    tooltip: stringValue(link.tooltip),
    ...(typeof link.url === "string" ? { url: stringValue(stripByteOrderMarks(link.url)) } : {}),
    tags: asArray(link.tags).filter((tag): tag is string => typeof tag === "string"),
    asDropdown: booleanValue(link.asDropdown),
    targetBlank: booleanValue(link.targetBlank),
    includeVars: booleanValue(link.includeVars),
    keepTime: booleanValue(link.keepTime),
    ...(link.placement === "inControlsMenu" ? { placement: link.placement } : {}),
  };
}

function queryOptions(panel: JsonRecord): JsonRecord {
  const result: JsonRecord = {};
  const mappings: Array<[string, string, "string" | "integer" | "boolean"]> = [
    ["timeFrom", "timeFrom", "string"],
    ["timeTo", "timeTo", "string"],
    ["maxDataPoints", "maxDataPoints", "integer"],
    ["timeShift", "timeShift", "string"],
    ["queryCachingTTL", "queryCachingTTL", "integer"],
    ["interval", "interval", "string"],
    ["cacheTimeout", "cacheTimeout", "string"],
    ["hideTimeOverride", "hideTimeOverride", "boolean"],
    ["timeCompare", "timeCompare", "string"],
  ];
  for (const [target, source, type] of mappings) {
    if (type === "integer" ? Number.isSafeInteger(panel[source]) : typeof panel[source] === type) {
      result[target] = panel[source];
    }
  }
  return result;
}

function queryRefIdAllocator(existing: Set<string>): () => string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const refIdForIndex = (index: number): string => index < letters.length
    ? letters.charAt(index)
    : `${refIdForIndex(Math.floor(index / letters.length) - 1)}${letters.charAt(index % letters.length)}`;
  let index = 0;
  return () => {
    let candidate = refIdForIndex(index++);
    while (existing.has(candidate)) candidate = refIdForIndex(index++);
    return candidate;
  };
}

function panelRepeatOptions(
  panel: JsonRecord,
  libraryPanels?: readonly ClassicDashboardLibraryPanel[],
): JsonRecord | undefined {
  let repeatSource = panel;
  if (!stringValue(panel.repeat)) {
    const libraryPanel = asRecord(panel.libraryPanel);
    const libraryPanelUid = stringValue(libraryPanel?.uid);
    const libraryDefinition = libraryPanelUid
      ? libraryPanels?.find((candidate) => candidate.uid === libraryPanelUid)
      : undefined;
    const definitionPanel = asRecord(libraryDefinition?.panel);
    if (definitionPanel) repeatSource = definitionPanel;
  }
  const value = stringValue(repeatSource.repeat);
  if (!value) return undefined;
  const direction = repeatSource.repeatDirection;
  const maxPerRow = repeatSource.maxPerRow;
  return {
    mode: "variable",
    value,
    ...(direction === "h" || direction === "v" ? { direction } : {}),
    ...(typeof maxPerRow === "number" && Number.isSafeInteger(maxPerRow) && maxPerRow > 0 ? { maxPerRow } : {}),
  };
}

function panelQueries(
  panel: JsonRecord,
  dataSources?: readonly ClassicDashboardDataSource[],
): JsonRecord[] {
  const panelDatasource = panel.datasource;
  const panelDatasourceRecord = asRecord(panelDatasource);
  const panelDatasourceUid = stringValue(panelDatasourceRecord?.uid);
  const panelDatasourceIsMixed = panelDatasourceUid === "-- Mixed --";
  const fallbackDatasource = panelDatasourceIsMixed
    ? undefined
    : typeof panelDatasource === "string"
      ? panelDatasource || undefined
      : panelDatasourceUid || stringValue(panelDatasourceRecord?.type) === "datasource"
        ? panelDatasource
        : undefined;
  const targets = asArray(panel.targets).map(asRecord).filter((target): target is JsonRecord => target !== undefined);
  const refIds = new Set(targets.map((target) => stringValue(target.refId)).filter((refId) => refId.length > 0));
  const nextQueryRefId = queryRefIdAllocator(refIds);
  const panelReference = datasourceParts(fallbackDatasource, dataSources, "");
  return targets.map((target) => {
    const refId = stringValue(target.refId) || nextQueryRefId();
    const targetDatasource = target.datasource;
    const targetDatasourceRecord = asRecord(targetDatasource);
    const targetDatasourceIsEmpty = targetDatasource === undefined
      || targetDatasource === null
      || targetDatasource === ""
      || (targetDatasourceRecord
        && !stringValue(targetDatasourceRecord.uid)
        && !stringValue(targetDatasourceRecord.name)
        && !stringValue(targetDatasourceRecord.type));
    const targetDatasourceType = stringValue(targetDatasourceRecord?.type);
    const targetReference = datasourceParts(targetDatasource, dataSources, "");
    const isExpressionDatasource = targetReference.name === "__expr__" || targetDatasourceType === "__expr__";
    const shouldApplyPanelReference = Boolean(panelReference.name)
      && panelReference.name !== "-- Mixed --"
      && !isExpressionDatasource
      && !targetDatasourceIsEmpty
      && Boolean(targetReference.name)
      && targetReference.name !== panelReference.name;
    const effectiveTarget = fallbackDatasource !== undefined && (targetDatasourceIsEmpty || shouldApplyPanelReference)
      ? { ...target, datasource: fallbackDatasource }
      : target;
    const query = dataQuery(effectiveTarget, fallbackDatasource, dataSources, "");
    return {
      kind: "PanelQuery",
      spec: {
        refId,
        hidden: booleanValue(target.hide),
        query,
      },
    };
  });
}

function panelTransformations(panel: JsonRecord): JsonRecord[] {
  return asArray(panel.transformations).flatMap((entry) => {
    const transformation = asRecord(entry);
    if (!transformation) return [];
    const spec: JsonRecord = { options: cloneRecord(transformation.options) };
    if (typeof transformation.refId === "string") spec.refId = transformation.refId;
    if (typeof transformation.disabled === "boolean") spec.disabled = transformation.disabled;
    if (typeof transformation.topic === "string") spec.topic = transformation.topic;
    if (asRecord(transformation.filter)) spec.filter = cloneRecord(transformation.filter);
    return [{ kind: "Transformation", group: stringValue(transformation.id), spec }];
  });
}

function panelLinks(value: unknown): JsonRecord[] {
  return asArray(value).flatMap((entry) => {
    const link = asRecord(entry);
    if (!link) return [];
    return [{
      title: stringValue(link.title),
      url: stringValue(stripByteOrderMarks(link.url)),
      ...(typeof link.targetBlank === "boolean" ? { targetBlank: link.targetBlank } : {}),
    }];
  });
}

function valueMappingResult(value: unknown): JsonRecord {
  const result = asRecord(value) ?? {};
  return {
    ...(typeof result.text === "string" ? { text: result.text } : {}),
    ...(typeof result.color === "string" ? { color: result.color } : {}),
    ...(typeof result.icon === "string" ? { icon: result.icon } : {}),
    ...(typeof result.index === "number" && Number.isFinite(result.index) ? { index: Math.trunc(result.index) } : {}),
  };
}

function fieldConfigMappings(value: unknown): JsonRecord[] {
  return asArray(value).flatMap((mappingValue): JsonRecord[] => {
    const mapping = asRecord(mappingValue);
    if (!mapping || typeof mapping.type !== "string") return [];
    const options = asRecord(mapping.options) ?? {};
    if (mapping.type === "value") {
      const values = Object.fromEntries(Object.entries(options).flatMap(([key, result]) => {
        if (!asRecord(result)) return [];
        return [[key, valueMappingResult(result)]];
      }));
      return [{ type: "value", options: values }];
    }
    if (mapping.type === "range") {
      if (options.from === undefined || options.from === null) {
        if (options.to === undefined || options.to === null) return [];
      }
      return [{
        type: "range",
        options: {
          from: typeof options.from === "number" ? options.from : null,
          to: typeof options.to === "number" ? options.to : null,
          result: valueMappingResult(options.result),
        },
      }];
    }
    if (mapping.type === "regex") {
      return [{ type: "regex", options: { pattern: stringValue(options.pattern), result: valueMappingResult(options.result) } }];
    }
    if (mapping.type === "special") {
      if (Object.keys(options).length === 0) return [];
      return [{ type: "special", options: { match: stringValue(options.match), result: valueMappingResult(options.result) } }];
    }
    return [];
  });
}

function fieldConfigActions(value: unknown): JsonRecord[] {
  return asArray(value).flatMap((actionValue) => {
    const action = asRecord(actionValue);
    if (!action) return [];
    const result: JsonRecord = {
      type: stringValue(action.type),
      title: stringValue(action.title),
    };
    if (typeof action.confirmation === "string" && action.confirmation) result.confirmation = action.confirmation;
    if (typeof action.oneClick === "boolean") result.oneClick = action.oneClick;
    for (const field of ["fetch", "infinity"] as const) {
      const options = asRecord(action[field]);
      if (!options) continue;
      result[field] = {
        method: stringValue(options.method),
        url: stringValue(options.url),
        ...(typeof options.body === "string" ? { body: options.body } : {}),
        ...(Array.isArray(options.queryParams) ? { queryParams: stringArrays(options.queryParams) } : {}),
        ...(Array.isArray(options.headers) ? { headers: stringArrays(options.headers) } : {}),
        ...(field === "infinity" ? { datasourceUid: stringValue(options.datasourceUid) } : {}),
      };
    }
    if (Array.isArray(action.variables)) {
      result.variables = asArray(action.variables).flatMap((variableValue) => {
        const variable = asRecord(variableValue);
        return variable ? [{ key: stringValue(variable.key), name: stringValue(variable.name), type: stringValue(variable.type) }] : [];
      });
    }
    const style = asRecord(action.style);
    if (style) result.style = { ...(typeof style.backgroundColor === "string" ? { backgroundColor: style.backgroundColor } : {}) };
    return [result];
  });
}

function stringArrays(value: unknown): string[][] {
  return asArray(value).flatMap((entry) => Array.isArray(entry)
    ? [entry.filter((item): item is string => typeof item === "string")]
    : []);
}

function fieldConfigDefaults(value: unknown): JsonRecord {
  const source = asRecord(value) ?? {};
  const defaults: JsonRecord = {};
  let hasDefaults = false;
  const stringFields = ["description", "displayName", "displayNameFromDS", "noValue", "path", "unit", "nullValueMode"];
  for (const field of stringFields) {
    if (typeof source[field] === "string") {
      defaults[field] = source[field];
      hasDefaults = true;
    }
  }
  const numericFields = ["decimals", "max", "min"];
  for (const field of numericFields) {
    if (typeof source[field] === "number" && Number.isFinite(source[field])) {
      defaults[field] = source[field];
      hasDefaults = true;
    }
  }
  for (const field of ["filterable", "writeable", "fieldMinMax"] as const) {
    if (typeof source[field] === "boolean") {
      defaults[field] = source[field];
      hasDefaults = true;
    }
  }
  const custom = asRecord(source.custom);
  if (custom) {
    defaults.custom = structuredClone(custom);
    hasDefaults = true;
  }
  const color = asRecord(source.color);
  if (color) {
    defaults.color = {
      mode: stringValue(color.mode),
      ...(typeof color.fixedColor === "string" ? { fixedColor: color.fixedColor } : {}),
      ...(typeof color.gradientColorTo === "string" ? { gradientColorTo: color.gradientColorTo } : {}),
      ...(typeof color.seriesBy === "string" ? { seriesBy: color.seriesBy } : {}),
      ...(typeof color.reverse === "boolean" ? { reverse: color.reverse } : {}),
      ...(typeof color.assignment === "string" ? { assignment: color.assignment } : {}),
    };
    hasDefaults = true;
  }
  if (Array.isArray(source.links)) {
    defaults.links = stripByteOrderMarks(source.links);
    hasDefaults = true;
  }
  if (Array.isArray(source.actions)) {
    const actions = fieldConfigActions(source.actions);
    if (actions.length > 0) defaults.actions = actions;
    hasDefaults = true;
  }
  if (source.mappings !== undefined) {
    const mappings = fieldConfigMappings(source.mappings);
    if (mappings.length > 0) defaults.mappings = mappings;
    hasDefaults = true;
  }
  const thresholds = asRecord(source.thresholds);
  if (thresholds) {
    defaults.thresholds = {
      mode: stringValue(thresholds.mode),
      steps: asArray(thresholds.steps).flatMap((stepValue) => {
        const step = asRecord(stepValue);
        if (!step) return [];
        return [{
          value: typeof step.value === "number" ? step.value : null,
          color: stringValue(step.color),
          ...(typeof step.valueExpr === "string" ? { valueExpr: step.valueExpr } : {}),
        }];
      }),
    };
    hasDefaults = true;
  }
  const variableMappings = asRecord(source.varMappings);
  if (variableMappings) {
    const entries = Object.entries(variableMappings).filter((entry): entry is [string, string] => typeof entry[1] === "string");
    if (entries.length > 0) {
      defaults.varMappings = Object.fromEntries(entries);
      hasDefaults = true;
    }
  }
  return hasDefaults ? defaults : { custom: {} };
}

function fieldConfigOverrides(value: unknown): JsonRecord[] {
  return asArray(value).flatMap((overrideValue) => {
    const override = asRecord(overrideValue);
    if (!override) return [];
    const matcher = asRecord(override.matcher) ?? {};
    return [{
      ...(typeof override.__systemRef === "string" ? { __systemRef: override.__systemRef } : {}),
      matcher: {
        id: stringValue(matcher.id),
        ...(matcher.options !== undefined ? { options: stripByteOrderMarks(matcher.options) } : {}),
        ...(matcher.scope === "series" || matcher.scope === "nested" || matcher.scope === "annotation" || matcher.scope === "exemplar"
          ? { scope: matcher.scope }
          : {}),
      },
      properties: asArray(override.properties).flatMap((propertyValue) => {
        const property = asRecord(propertyValue);
        if (!property) return [];
        return [{ id: stringValue(property.id), ...(property.value !== undefined ? { value: stripByteOrderMarks(property.value) } : {}) }];
      }),
    }];
  });
}

function fieldConfigSource(value: unknown): JsonRecord {
  const source = asRecord(value) ?? {};
  return {
    defaults: fieldConfigDefaults(source.defaults),
    overrides: fieldConfigOverrides(source.overrides),
  };
}

function panelElement(
  panel: JsonRecord,
  id: number,
  dataSources?: readonly ClassicDashboardDataSource[],
): JsonRecord {
  let plugin = stringValue(panel.type, "timeseries");
  const libraryPanel = asRecord(panel.libraryPanel);
  if (libraryPanel) {
    return {
      kind: "LibraryPanel",
      spec: {
        id,
        title: stringValue(panel.title),
        libraryPanel: {
          name: stringValue(libraryPanel.name),
          uid: stringValue(libraryPanel.uid),
        },
      },
    };
  }
  const fieldConfig = fieldConfigSource(panel.fieldConfig);
  const options = cloneRecord(panel.options);
  let autoMigrateFrom = stringValue(panel.autoMigrateFrom);
  const originalOptions = originalPanelOptions(panel);
  if (!autoMigrateFrom) {
    const target = angularPanelMigrationTarget(plugin, panel);
    if (target) {
      autoMigrateFrom = plugin;
      plugin = target;
    } else if (Object.keys(originalOptions).length > 0) {
      autoMigrateFrom = plugin;
    }
  }
  if (autoMigrateFrom) {
    options.__angularMigration = { autoMigrateFrom, originalOptions };
  }
  const cleanedOptions = stripByteOrderMarks(options) as JsonRecord;
  return {
    kind: "Panel",
    spec: {
      id,
      title: stringValue(panel.title),
      ...(typeof panel.description === "string" ? { description: panel.description } : {}),
      ...(typeof panel.subtitle === "string" ? { subtitle: panel.subtitle } : {}),
      links: panelLinks(panel.links),
      data: {
        kind: "QueryGroup",
        spec: {
          queries: panelQueries(panel, dataSources),
          transformations: panelTransformations(panel),
          queryOptions: queryOptions(panel),
        },
      },
      vizConfig: {
        kind: "VizConfig",
        group: plugin,
        version: "v0",
        spec: {
          options: cleanedOptions,
          fieldConfig,
          ...(typeof panel.pluginVersion === "string" ? { pluginVersion: panel.pluginVersion } : {}),
        },
      },
      ...(typeof panel.transparent === "boolean" ? { transparent: panel.transparent } : {}),
    },
  };
}

function gridPosition(panel: JsonRecord): { x: number; y: number; width: number; height: number } {
  const position = asRecord(panel.gridPos);
  return {
    x: integerValue(position?.x, 0),
    y: integerValue(position?.y, 0),
    width: integerValue(position?.w, 6),
    height: integerValue(position?.h, 3),
  };
}

const gridColumns = 24;
const defaultLegacyRowHeight = 7;

function legacyGridHeight(value: unknown, fallback: number): number {
  const pixels = typeof value === "string" ? Number.parseInt(value, 10) : value;
  return typeof pixels === "number" && pixels > 0 ? Math.ceil(Math.max(pixels, 90) / 38) : fallback;
}

/** Fills a row from left to right, stacks panels that are lower than the row, and wraps when the row is full. */
function legacyRowPlacement(top: number, rowHeight: number) {
  const columnBottoms = new Array<number>(gridColumns).fill(top);
  let lineTop = top;
  return {
    place(width: number, height: number): { x: number; y: number } {
      let x = 0;
      let y = Number.POSITIVE_INFINITY;
      for (let column = 0; column <= gridColumns - width; column += 1) {
        let bottom = columnBottoms[column]!;
        // A tie keeps the leftmost placement, so stop once this window cannot win.
        for (let i = column + 1; i < column + width && bottom < y; i += 1) {
          bottom = Math.max(bottom, columnBottoms[i]!);
        }
        if (bottom < y) {
          x = column;
          y = bottom;
        }
      }
      if (y >= lineTop + rowHeight) {
        lineTop = Math.max(...columnBottoms);
        columnBottoms.fill(lineTop);
        x = 0;
        y = lineTop;
      }
      columnBottoms.fill(y + height, x, x + width);
      return { x, y };
    },
    bottom: () => Math.max(...columnBottoms),
  };
}

/** Dashboards before schema version 16 keep their panels in `rows`, with a width in twelfths and a height in pixels. */
function legacyRowPanels(dashboard: JsonRecord): JsonRecord[] {
  if (integerValue(dashboard.schemaVersion, 0) >= 16) return [];
  const rows = asArray(dashboard.rows)
    .map(asRecord)
    .filter((row): row is JsonRecord => row !== undefined && !row.repeatIteration);
  const showRows = rows.some((row) => row.collapse || row.showTitle || row.repeat);
  const result: JsonRecord[] = [];
  let y = 0;
  for (const row of rows) {
    const rowY = y;
    if (showRows) y += 1;
    const rowHeight = legacyGridHeight(row.height, defaultLegacyRowHeight);
    const placement = legacyRowPlacement(y, rowHeight);
    const panels = asArray(row.panels).flatMap((value) => {
      const panel = asRecord(value);
      if (!panel) return [];
      const width = Math.min(gridColumns, Math.max(1, Math.floor(numberValue(panel.span, 0) || 4) * 2));
      const height = legacyGridHeight(panel.height, rowHeight);
      return [{ ...panel, gridPos: { ...placement.place(width, height), w: width, h: height } }];
    });
    const collapsed = Boolean(row.collapse);
    if (showRows) {
      result.push({
        type: "row",
        title: row.title,
        collapsed,
        repeat: row.repeat,
        gridPos: { x: 0, y: rowY, w: gridColumns, h: 1 },
        panels: collapsed ? panels : [],
      });
    }
    if (!collapsed) {
      for (const panel of panels) result.push(panel);
      y = placement.bottom();
    }
  }
  return result;
}

function classicAnnotationFilter(value: unknown): JsonRecord | undefined {
  const filter = asRecord(value);
  if (!filter) return undefined;
  return {
    ...(filter.exclude === true ? { exclude: true } : {}),
    ids: asArray(filter.ids).filter((id): id is number => typeof id === "number" && Number.isFinite(id)),
  };
}

function classicAnnotationMappings(value: unknown): JsonRecord | undefined {
  const mappings = asRecord(value);
  if (!mappings) return undefined;
  const result: JsonRecord = {};
  for (const [key, value] of Object.entries(mappings)) {
    if (typeof value === "string" && value) {
      result[key] = { source: "field", value };
      continue;
    }
    const mapping = asRecord(value);
    if (!mapping) continue;
    const source = stringValue(mapping.source, "field");
    const converted: JsonRecord = { source };
    if (typeof mapping.value === "string" && mapping.value) converted.value = mapping.value;
    if (typeof mapping.regex === "string" && mapping.regex) converted.regex = mapping.regex;
    if (source === "skip" || typeof converted.value === "string") result[key] = converted;
  }
  return result;
}

function legacyAnnotationFilter(value: unknown): JsonRecord | undefined {
  const filter = asRecord(value);
  if (!filter) return undefined;
  const result: JsonRecord = {};
  if (filter.exclude === true) result.exclude = true;
  const ids = asArray(filter.ids).filter((id): id is number => typeof id === "number" && Number.isFinite(id));
  if (ids.length > 0) result.ids = ids;
  return Object.keys(result).length > 0 ? result : undefined;
}

function classicAnnotations(
  value: unknown,
  dataSources?: readonly ClassicDashboardDataSource[],
): JsonRecord[] {
  const annotations = asRecord(value);
  return asArray(annotations?.list).flatMap((entry) => {
    const annotation = asRecord(entry);
    if (!annotation) return [];
    const target = asRecord(annotation.target ?? annotation.query) ?? {};
    const datasource = datasourceParts(annotation.datasource, dataSources, defaultDatasourceType(dataSources));
    const querySpec = structuredClone(target);
    delete querySpec.datasource;
    const query = {
      kind: "DataQuery",
      group: datasource.group,
      version: "v0",
      ...(datasource.name ? { datasource: { name: datasource.name } } : {}),
      spec: querySpec,
    };
    const builtInValue = annotation.builtIn ?? annotation.isDefault;
    const builtIn = typeof builtInValue === "boolean"
      ? builtInValue
      : typeof builtInValue === "number"
        ? builtInValue !== 0
        : undefined;
    const handled = new Set(["name", "datasource", "enable", "hide", "iconColor", "filter", "target", "query", "builtIn", "isDefault", "mappings"]);
    const legacyOptions = Object.fromEntries(Object.entries(annotation).filter(([key]) => !handled.has(key)));
    return [{
      kind: "AnnotationQuery",
      spec: {
        query,
        enable: booleanValue(annotation.enable),
        hide: booleanValue(annotation.hide),
        iconColor: stringValue(annotation.iconColor, "#5794F2"),
        name: stringValue(annotation.name, "Annotations & Alerts"),
        ...(builtIn !== undefined ? { builtIn } : {}),
        ...(classicAnnotationFilter(annotation.filter) ? { filter: classicAnnotationFilter(annotation.filter) } : {}),
        ...(classicAnnotationMappings(annotation.mappings) ? { mappings: classicAnnotationMappings(annotation.mappings) } : {}),
        ...(Object.keys(legacyOptions).length > 0 ? { legacyOptions } : {}),
      },
    }];
  });
}

function stringArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? [...value] : fallback;
}

export function classicDashboardToV2Spec(
  dashboard: JsonRecord,
  dataSources?: readonly ClassicDashboardDataSource[],
  libraryPanels?: readonly ClassicDashboardLibraryPanel[],
): JsonRecord {
  const title = stringValue(dashboard.title);
  if (!title) {
    throw new ResourceStoreError(400, "Invalid", "dashboard.title must be a non-empty string", { field: "dashboard.title" });
  }

  const elements: JsonRecord = {};
  const items: JsonRecord[] = [];
  const usedIds = new Set<number>();
  let nextPanelId = 1;
  const addPanel = (panel: JsonRecord, yOverride?: number): JsonRecord => {
    let id = integerValue(panel.id, nextPanelId);
    if (id < 0 || usedIds.has(id)) {
      while (usedIds.has(nextPanelId)) {
        nextPanelId = nextPanelId === Number.MAX_SAFE_INTEGER ? 1 : nextPanelId + 1;
      }
      id = nextPanelId;
    }
    usedIds.add(id);
    nextPanelId = id === Number.MAX_SAFE_INTEGER ? 1 : Math.max(nextPanelId, id + 1);
    const name = `panel-${id}`;
    elements[name] = panelElement(panel, id, dataSources);
    const position = gridPosition(panel);
    const repeat = panelRepeatOptions(panel, libraryPanels);
    return {
      kind: "GridLayoutItem",
      spec: {
        x: position.x,
        y: yOverride ?? position.y,
        width: position.width,
        height: position.height,
        element: { kind: "ElementReference", name },
        ...(repeat ? { repeat } : {}),
      },
    };
  };
  const panelValues = [...asArray(dashboard.panels), ...legacyRowPanels(dashboard)];
  const hasRows = panelValues.some((value) => asRecord(value)?.type === "row");
  let layout: JsonRecord;
  if (!hasRows) {
    for (const value of panelValues) {
      const panel = asRecord(value);
      if (panel) items.push(addPanel(panel));
    }
    layout = { kind: "GridLayout", spec: { items } };
  } else {
    const rows: JsonRecord[] = [];
    let currentRow: JsonRecord | undefined;
    let legacyRowY = 0;
    const makeRow = (panel: JsonRecord, rowItems: JsonRecord[], hideHeader = false): JsonRecord => ({
      kind: "RowsLayoutRow",
      spec: {
        collapse: booleanValue(panel.collapsed),
        title: stringValue(panel.title),
        ...(hideHeader ? { hideHeader: true } : {}),
        ...(typeof panel.repeat === "string" && panel.repeat
          ? { repeat: { mode: "variable", value: panel.repeat } }
          : {}),
        layout: { kind: "GridLayout", spec: { items: rowItems } },
      },
    });

    for (const value of panelValues) {
      const panel = asRecord(value);
      if (!panel) continue;
      const position = gridPosition(panel);
      if (panel.type === "row") {
        if (asRecord(panel.gridPos)) legacyRowY = position.y;
        if (currentRow) rows.push(currentRow);
        const rowItems = asArray(panel.panels).flatMap((childValue) => {
          const child = asRecord(childValue);
          return child ? [addPanel(child, gridPosition(child).y - legacyRowY - 1)] : [];
        });
        currentRow = makeRow(panel, rowItems);
        continue;
      }

      if (currentRow) {
        const item = addPanel(panel, position.y - legacyRowY - 1);
        const rowSpec = asRecord(currentRow.spec) ?? {};
        const rowLayout = asRecord(rowSpec.layout) ?? {};
        const gridSpec = asRecord(rowLayout.spec) ?? {};
        const rowItems = asArray(gridSpec.items);
        rowItems.push(item);
        currentRow = {
          ...currentRow,
          spec: {
            ...rowSpec,
            layout: { ...rowLayout, spec: { ...gridSpec, items: rowItems } },
          },
        };
      } else {
        legacyRowY = -1;
        currentRow = makeRow({}, [addPanel(panel, 0)], true);
      }
    }
    if (currentRow) rows.push(currentRow);
    layout = { kind: "RowsLayout", spec: { rows } };
  }

  const time = asRecord(dashboard.time) ?? {};
  const timepicker = asRecord(dashboard.timepicker) ?? {};
  const autoRefreshIntervals = stringArray(timepicker.refresh_intervals, ["5s", "10s", "30s", "1m", "5m", "15m", "30m", "1h", "2h", "1d"]);
  const timeSettings: JsonRecord = {
    from: stringValue(time.from, "now-6h"),
    to: stringValue(time.to, "now"),
    ...(typeof dashboard.timezone === "string"
      ? (dashboard.timezone ? { timezone: dashboard.timezone } : {})
      : { timezone: "browser" }),
    autoRefresh: typeof dashboard.refresh === "string" ? dashboard.refresh : "",
    autoRefreshIntervals,
    hideTimepicker: booleanValue(timepicker.hidden),
    fiscalYearStartMonth: integerValue(dashboard.fiscalYearStartMonth, 0),
    ...(typeof timepicker.nowDelay === "string" ? { nowDelay: timepicker.nowDelay } : {}),
    ...(dashboard.weekStart === "saturday" || dashboard.weekStart === "monday" || dashboard.weekStart === "sunday"
      ? { weekStart: dashboard.weekStart }
      : {}),
    ...(Array.isArray(timepicker.quick_ranges)
      ? { quickRanges: timepicker.quick_ranges.map((entry) => {
        const range = asRecord(entry) ?? {};
        return {
          display: stringValue(range.display),
          from: stringValue(range.from),
          to: stringValue(range.to),
        };
      }) }
      : {}),
  };

  return {
    title,
    ...(typeof dashboard.description === "string" ? { description: dashboard.description } : {}),
    editable: typeof dashboard.editable === "boolean" ? dashboard.editable : true,
    liveNow: typeof dashboard.liveNow === "boolean" ? dashboard.liveNow : false,
    ...(typeof dashboard.revision === "number"
      && Number.isSafeInteger(dashboard.revision)
      && dashboard.revision >= 0
      && dashboard.revision <= 65_535
      ? { revision: dashboard.revision }
      : {}),
    annotations: classicAnnotations(dashboard.annotations, dataSources),
    cursorSync: dashboard.graphTooltip === 1 ? "Crosshair" : dashboard.graphTooltip === 2 ? "Tooltip" : "Off",
    elements,
    layout,
    links: asArray(dashboard.links).map(classicLink).filter((link): link is JsonRecord => link !== undefined),
    preload: booleanValue(dashboard.preload),
    tags: stringArray(dashboard.tags, []),
    timeSettings,
    variables: asArray(asRecord(dashboard.templating)?.list)
      .map((variable) => classicVariable(variable, dataSources))
      .filter((variable): variable is JsonRecord => variable !== undefined),
    ...(dashboard.hideControlsInKiosk === true ? { hideControlsInKiosk: true } : {}),
  };
}

function legacyDatasource(queryValue: unknown): JsonRecord | undefined {
  const query = asRecord(queryValue);
  if (!query) return undefined;
  const datasource = asRecord(query.datasource);
  const type = stringValue(query.group);
  const uid = stringValue(datasource?.name);
  return type || uid ? { ...(type ? { type } : {}), ...(uid ? { uid } : {}) } : undefined;
}

function legacyQuery(queryValue: unknown): JsonRecord {
  const query = asRecord(queryValue) ?? {};
  const spec = cloneRecord(query.spec);
  const datasource = legacyDatasource(query);
  return {
    ...spec,
    ...(typeof query.refId === "string" ? { refId: query.refId } : {}),
    ...(datasource ? { datasource } : {}),
  };
}

function legacyPanel(elementName: string, elementValue: unknown, position: JsonRecord): JsonRecord | undefined {
  const element = asRecord(elementValue);
  const spec = asRecord(element?.spec);
  if (!element || !spec) return undefined;
  if (element.kind === "LibraryPanel") {
    const libraryPanel = asRecord(spec.libraryPanel) ?? {};
    return {
      id: integerValue(spec.id, 0),
      type: "library-panel-ref",
      title: stringValue(spec.title),
      gridPos: {
        x: integerValue(position.x, 0),
        y: integerValue(position.y, 0),
        w: integerValue(position.width, 24),
        h: integerValue(position.height, 8),
      },
      libraryPanel: {
        name: stringValue(libraryPanel.name),
        uid: stringValue(libraryPanel.uid),
      },
    };
  }
  if (element.kind !== "Panel") return undefined;
  const vizConfig = asRecord(spec.vizConfig);
  const vizSpec = asRecord(vizConfig?.spec);
  const data = asRecord(spec.data);
  const dataSpec = asRecord(data?.spec);
  const queries = asArray(dataSpec?.queries).flatMap((queryValue) => {
    const query = asRecord(queryValue);
    const querySpec = asRecord(query?.spec);
    if (!querySpec) return [];
    const target = legacyQuery(querySpec.query);
    if (typeof querySpec.refId === "string") target.refId = querySpec.refId;
    if (typeof querySpec.hidden === "boolean") target.hide = querySpec.hidden;
    return [target];
  });
  const transformations = asArray(dataSpec?.transformations).flatMap((value) => {
    const transformation = asRecord(value);
    const transformationSpec = asRecord(transformation?.spec);
    if (!transformation || !transformationSpec) return [];
    return [{
      id: stringValue(transformation.group),
      options: cloneRecord(transformationSpec.options),
      ...(typeof transformationSpec.refId === "string" ? { refId: transformationSpec.refId } : {}),
      ...(typeof transformationSpec.disabled === "boolean" ? { disabled: transformationSpec.disabled } : {}),
      ...(typeof transformationSpec.topic === "string" ? { topic: transformationSpec.topic } : {}),
      ...(asRecord(transformationSpec.filter) ? { filter: cloneRecord(transformationSpec.filter) } : {}),
    }];
  });
  const links = asArray(spec.links).flatMap((value) => {
    const link = asRecord(value);
    if (!link) return [];
    return [{
      title: stringValue(link.title),
      url: stringValue(link.url),
      ...(typeof link.targetBlank === "boolean" ? { targetBlank: link.targetBlank } : {}),
    }];
  });
  const queryOptions = cloneRecord(dataSpec?.queryOptions);
  return {
    id: integerValue(spec.id, 0),
    type: stringValue(vizConfig?.group, "table"),
    title: stringValue(spec.title),
    ...(typeof vizSpec?.pluginVersion === "string" ? { pluginVersion: vizSpec.pluginVersion } : {}),
    ...(typeof spec.description === "string" ? { description: spec.description } : {}),
    ...(typeof spec.subtitle === "string" ? { subtitle: spec.subtitle } : {}),
    gridPos: {
      x: integerValue(position.x, 0),
      y: integerValue(position.y, 0),
      w: integerValue(position.width, 24),
      h: integerValue(position.height, 8),
    },
    options: cloneRecord(vizSpec?.options),
    fieldConfig: cloneRecord(vizSpec?.fieldConfig),
    targets: queries,
    transformations,
    links,
    ...queryOptions,
    ...(typeof spec.transparent === "boolean" ? { transparent: spec.transparent } : {}),
  };
}

function layoutToLegacyPanels(layoutValue: unknown, elements: JsonRecord, yOffset = 0): { panels: JsonRecord[]; height: number } {
  const layout = asRecord(layoutValue);
  const spec = asRecord(layout?.spec);
  if (!layout || !spec) return { panels: [], height: 0 };
  if (layout.kind === "GridLayout") {
    const panels: JsonRecord[] = [];
    let height = 0;
    for (const itemValue of asArray(spec.items)) {
      const item = asRecord(itemValue);
      const itemSpec = asRecord(item?.spec);
      const ref = asRecord(itemSpec?.element);
      const name = stringValue(ref?.name);
      const position = {
        x: itemSpec?.x,
        y: yOffset + integerValue(itemSpec?.y, height),
        width: itemSpec?.width,
        height: integerValue(itemSpec?.height, 3),
      };
      const panel = legacyPanel(name, elements[name], position);
      if (!panel) continue;
      const repeat = asRecord(itemSpec?.repeat);
      if (repeat) {
        panel.repeat = stringValue(repeat.value);
        if (repeat.direction === "h" || repeat.direction === "v") panel.repeatDirection = repeat.direction;
        if (typeof repeat.maxPerRow === "number") panel.maxPerRow = repeat.maxPerRow;
      }
      panels.push(panel);
      height = Math.max(height, integerValue(itemSpec?.y, 0) + integerValue(itemSpec?.height, 3));
    }
    return { panels, height };
  }
  if (layout.kind === "AutoGridLayout") {
    const panels: JsonRecord[] = [];
    const columnCount = Math.max(1, numberValue(spec.maxColumnCount, 3));
    const width = Math.max(1, Math.trunc(24 / columnCount));
    const customHeight = numberValue(spec.rowHeight, 0);
    const rowHeight = spec.rowHeightMode === "short"
      ? 5
      : spec.rowHeightMode === "tall"
        ? 14
        : spec.rowHeightMode === "custom" && customHeight > 0
          ? Math.ceil(customHeight / 38)
          : 9;
    let maxY = 0;
    let x = 0;
    let y = 0;
    asArray(spec.items).forEach((itemValue) => {
      const itemSpec = asRecord(asRecord(itemValue)?.spec);
      const ref = asRecord(itemSpec?.element);
      const name = stringValue(ref?.name);
      const panel = legacyPanel(name, elements[name], {
        x,
        y: yOffset + y,
        width,
        height: rowHeight,
      });
      const repeat = asRecord(itemSpec?.repeat);
      if (panel) {
        if (repeat) {
          panel.repeat = stringValue(repeat.value);
          panel.repeatDirection = "h";
          panel.maxPerRow = Math.trunc(columnCount);
        }
        panels.push(panel);
      }
      maxY = Math.max(maxY, y + rowHeight);
      x += width;
      if (x >= 24) {
        x = 0;
        y += rowHeight;
      }
    });
    return { panels, height: maxY };
  }
  if (layout.kind === "RowsLayout") {
    const panels: JsonRecord[] = [];
    let nextOffset = yOffset;
    for (const rowValue of asArray(spec.rows)) {
      const rowSpec = asRecord(asRecord(rowValue)?.spec);
      if (!rowSpec) continue;
      const collapsed = booleanValue(rowSpec.collapse);
      const hiddenHeader = booleanValue(rowSpec.hideHeader);
      const rowLayoutValue = asRecord(rowSpec.layout);
      const rowLayoutSpec = asRecord(rowLayoutValue?.spec);
      const hasContent = rowLayoutValue?.kind === "GridLayout"
        ? asArray(rowLayoutSpec?.items).length > 0
        : rowLayoutValue?.kind === "AutoGridLayout" || rowLayoutValue?.kind === "RowsLayout" || rowLayoutValue?.kind === "TabsLayout";
      const repeat = asRecord(rowSpec.repeat);
      if (hiddenHeader) {
        const content = layoutToLegacyPanels(rowSpec.layout, elements, nextOffset);
        for (const panel of content.panels) panels.push(panel);
        nextOffset += content.height;
        continue;
      }

      const rowPanel: JsonRecord = {
        id: 0,
        type: "row",
        title: stringValue(rowSpec.title),
        collapsed,
        ...(typeof repeat?.value === "string" && repeat.value ? { repeat: repeat.value } : {}),
        ...((hasContent || collapsed) ? { gridPos: { x: 0, y: nextOffset, w: 24, h: 1 } } : {}),
      };
      const rowContentOffset = nextOffset + 1;
      const rowLayout = layoutToLegacyPanels(rowSpec.layout, elements, rowContentOffset);
      if (collapsed) {
        if (rowLayout.panels.length > 0) rowPanel.panels = rowLayout.panels;
        panels.push(rowPanel);
        nextOffset += 1;
      } else {
        panels.push(rowPanel);
        for (const panel of rowLayout.panels) panels.push(panel);
        nextOffset += 1 + rowLayout.height;
      }
    }
    return { panels, height: nextOffset - yOffset };
  }
  if (layout.kind === "TabsLayout") {
    const panels: JsonRecord[] = [];
    let nextOffset = yOffset;
    for (const tabValue of asArray(spec.tabs)) {
      const tabSpec = asRecord(asRecord(tabValue)?.spec);
      if (!tabSpec) continue;
      const tabLayout = layoutToLegacyPanels(tabSpec.layout, elements, nextOffset + 1);
      panels.push({
        id: 0,
        type: "row",
        title: stringValue(tabSpec.title),
        collapsed: false,
        gridPos: { x: 0, y: nextOffset, w: 24, h: 1 },
        panels: [],
        ...(typeof asRecord(tabSpec.repeat)?.value === "string" && stringValue(asRecord(tabSpec.repeat)?.value)
          ? { repeat: stringValue(asRecord(tabSpec.repeat)?.value) }
          : {}),
      });
      for (const panel of tabLayout.panels) panels.push(panel);
      nextOffset += 1 + tabLayout.height;
    }
    return { panels, height: nextOffset - yOffset };
  }
  return { panels: [], height: 0 };
}

function assignRowIds(panels: JsonRecord[], startingId: number): number {
  let nextId = startingId;
  for (const panel of panels) {
    if (panel.type === "row") panel.id = nextId++;
    const nested = asArray(panel.panels).map((entry) => asRecord(entry)).filter((entry): entry is JsonRecord => entry !== undefined);
    nextId = assignRowIds(nested, nextId);
  }
  return nextId;
}

function legacyVariable(value: unknown): JsonRecord | undefined {
  const variable = asRecord(value);
  const spec = asRecord(variable?.spec);
  if (!variable || !spec) return undefined;
  const kindTypes: Record<string, string> = {
    QueryVariable: "query",
    TextVariable: "textbox",
    ConstantVariable: "constant",
    DatasourceVariable: "datasource",
    IntervalVariable: "interval",
    CustomVariable: "custom",
    GroupByVariable: "groupby",
    AdhocVariable: "adhoc",
    SwitchVariable: "switch",
  };
  const type = kindTypes[variable.kind as string] ?? "query";
  const current = variable.kind === "SwitchVariable"
    ? stringValue(spec.current, "false")
    : cloneRecord(spec.current);
  const base: JsonRecord = {
    type,
    name: stringValue(spec.name),
    current,
    hide: spec.hide === "hideLabel" ? 1 : spec.hide === "hideVariable" ? 2 : 0,
    skipUrlSync: booleanValue(spec.skipUrlSync),
    ...(typeof spec.label === "string" ? { label: spec.label } : {}),
    ...(typeof spec.description === "string" ? { description: spec.description } : {}),
  };
  if (variable.kind === "QueryVariable") {
    return {
      ...base,
      query: legacyQuery(spec.query),
      refresh: spec.refresh === "onDashboardLoad" ? 1 : spec.refresh === "onTimeRangeChanged" ? 2 : 0,
      regex: stringValue(spec.regex),
      sort: legacyVariableSort(spec.sort),
      ...(spec.regexApplyTo === "value" || spec.regexApplyTo === "text" ? { regexApplyTo: spec.regexApplyTo } : {}),
      options: variableOptions(spec.options),
      ...(asArray(spec.staticOptions).length > 0 ? { staticOptions: variableOptions(spec.staticOptions) } : {}),
      ...(spec.staticOptionsOrder === "before" || spec.staticOptionsOrder === "after" || spec.staticOptionsOrder === "sorted"
        ? { staticOptionsOrder: spec.staticOptionsOrder }
        : {}),
      multi: booleanValue(spec.multi),
      includeAll: booleanValue(spec.includeAll),
      allowCustomValue: booleanValue(spec.allowCustomValue, true),
      ...(typeof spec.definition === "string" ? { definition: spec.definition } : {}),
      ...(typeof spec.allValue === "string" ? { allValue: spec.allValue } : {}),
    };
  }
  if (variable.kind === "DatasourceVariable") {
    return {
      ...base,
      query: stringValue(spec.pluginId),
      refresh: spec.refresh === "onDashboardLoad" ? 1 : spec.refresh === "onTimeRangeChanged" ? 2 : 0,
      regex: stringValue(spec.regex),
      options: variableOptions(spec.options),
      multi: booleanValue(spec.multi),
      includeAll: booleanValue(spec.includeAll),
      allowCustomValue: booleanValue(spec.allowCustomValue, true),
      ...(typeof spec.allValue === "string" ? { allValue: spec.allValue } : {}),
    };
  }
  if (variable.kind === "AdhocVariable" || variable.kind === "GroupByVariable") {
    const datasource = {
      ...(typeof variable.group === "string" ? { type: variable.group } : {}),
      ...(typeof asRecord(variable.datasource)?.name === "string" ? { uid: asRecord(variable.datasource)?.name as string } : {}),
    };
    return {
      ...base,
      ...(Object.keys(datasource).length ? { datasource } : {}),
      ...(variable.kind === "AdhocVariable"
        ? {
          baseFilters: asArray(spec.baseFilters),
          filters: asArray(spec.filters),
          defaultKeys: asArray(spec.defaultKeys),
          allowCustomValue: booleanValue(spec.allowCustomValue, true),
        }
        : {
          options: variableOptions(spec.options),
          multi: booleanValue(spec.multi),
          ...(asRecord(spec.defaultValue) ? { defaultValue: variableOption(spec.defaultValue) } : {}),
        }),
    };
  }
  return {
    ...base,
    ...(typeof spec.query === "string" ? { query: spec.query } : {}),
    ...(typeof spec.refresh === "string" ? { refresh: spec.refresh === "onDashboardLoad" ? 1 : spec.refresh === "onTimeRangeChanged" ? 2 : 0 } : {}),
    ...(spec.options !== undefined ? { options: variableOptions(spec.options) } : {}),
    ...(typeof spec.multi === "boolean" ? { multi: spec.multi } : {}),
    ...(typeof spec.includeAll === "boolean" ? { includeAll: spec.includeAll } : {}),
    ...(typeof spec.auto === "boolean" ? { auto: spec.auto } : {}),
    ...(typeof spec.auto_min === "string" ? { auto_min: spec.auto_min } : {}),
    ...(typeof spec.auto_count === "number" ? { auto_count: spec.auto_count } : {}),
    ...(typeof spec.enabledValue === "string" ? { enabledValue: spec.enabledValue } : {}),
    ...(typeof spec.disabledValue === "string" ? { disabledValue: spec.disabledValue } : {}),
  };
}

export function v2DashboardToClassicSpec(spec: JsonRecord): JsonRecord {
  const elements = asRecord(spec.elements) ?? {};
  const layout = layoutToLegacyPanels(spec.layout, elements);
  const largestPanelId = Object.values(elements).reduce<number>((largest, value) => {
    const elementSpec = asRecord(asRecord(value)?.spec);
    return Math.max(largest, integerValue(elementSpec?.id, 0));
  }, 0);
  assignRowIds(layout.panels, largestPanelId + 1);
  const timeSettings = asRecord(spec.timeSettings) ?? {};
  const annotations = asArray(spec.annotations).flatMap((value) => {
    const annotation = asRecord(value);
    const annotationSpec = asRecord(annotation?.spec);
    if (!annotation || !annotationSpec) return [];
    const query = asRecord(annotationSpec.query);
    const target = cloneRecord(query?.spec);
    const legacyAnnotation: JsonRecord = {
      name: stringValue(annotationSpec.name),
      enable: booleanValue(annotationSpec.enable, true),
      hide: booleanValue(annotationSpec.hide),
      iconColor: stringValue(annotationSpec.iconColor),
      ...(Object.keys(target).length > 0 ? { target } : {}),
      ...(legacyDatasource(query) ? { datasource: legacyDatasource(query) } : {}),
    };
    if (annotationSpec.builtIn === true) {
      legacyAnnotation.builtIn = 1;
      legacyAnnotation.type = "dashboard";
    }
    const filter = legacyAnnotationFilter(annotationSpec.filter);
    if (filter) legacyAnnotation.filter = filter;
    const mappings = classicAnnotationMappings(annotationSpec.mappings);
    if (mappings && Object.keys(mappings).length > 0) legacyAnnotation.mappings = mappings;
    const legacyOptions = asRecord(annotationSpec.legacyOptions);
    if (legacyOptions) {
      const handled = new Set(["name", "enable", "hide", "iconColor", "datasource", "target", "filter", "builtIn", "placement", "mappings"]);
      for (const [key, option] of Object.entries(legacyOptions)) {
        if (!handled.has(key)) legacyAnnotation[key] = option;
      }
    }
    return [legacyAnnotation];
  });
  const links = asArray(spec.links).flatMap((value) => {
    const link = asRecord(value);
    if (!link) return [];
    return [{
      title: stringValue(link.title),
      type: link.type === "dashboards" ? "dashboards" : "link",
      icon: stringValue(link.icon),
      tooltip: stringValue(link.tooltip),
      ...(typeof link.url === "string" ? { url: link.url } : {}),
      tags: stringArray(link.tags, []),
      asDropdown: booleanValue(link.asDropdown),
      targetBlank: booleanValue(link.targetBlank),
      includeVars: booleanValue(link.includeVars),
      keepTime: booleanValue(link.keepTime),
      ...(link.placement === "inControlsMenu" ? { placement: link.placement } : {}),
    }];
  });
  const timepicker: JsonRecord = {
    ...(booleanValue(timeSettings.hideTimepicker) ? { hidden: true } : {}),
    ...(stringArray(timeSettings.autoRefreshIntervals, []).length > 0
      ? { refresh_intervals: stringArray(timeSettings.autoRefreshIntervals, []) }
      : {}),
    ...(typeof timeSettings.nowDelay === "string" ? { nowDelay: timeSettings.nowDelay } : {}),
    ...(Array.isArray(timeSettings.quickRanges) && timeSettings.quickRanges.length > 0
      ? {
        quick_ranges: timeSettings.quickRanges.map((value) => {
          const range = asRecord(value) ?? {};
          return { display: stringValue(range.display), from: stringValue(range.from), to: stringValue(range.to) };
        }),
      }
      : {}),
  };
  const variables = asArray(spec.variables).map(legacyVariable).filter((variable): variable is JsonRecord => variable !== undefined);
  const output: JsonRecord = {
    title: stringValue(spec.title),
    schemaVersion: GRAFANA_CLASSIC_SCHEMA_VERSION,
    editable: typeof spec.editable === "boolean" ? spec.editable : true,
    ...(typeof spec.description === "string" ? { description: spec.description } : {}),
    ...(typeof spec.liveNow === "boolean" ? { liveNow: spec.liveNow } : {}),
    ...(typeof spec.revision === "number"
      && Number.isSafeInteger(spec.revision)
      && spec.revision >= 0
      && spec.revision <= 65_535
      ? { revision: spec.revision }
      : {}),
    time: { from: stringValue(timeSettings.from, "now-6h"), to: stringValue(timeSettings.to, "now") },
    refresh: stringValue(timeSettings.autoRefresh),
    fiscalYearStartMonth: integerValue(timeSettings.fiscalYearStartMonth, 0),
    ...(typeof timeSettings.timezone === "string" ? { timezone: timeSettings.timezone } : {}),
    ...(timeSettings.weekStart === "saturday" || timeSettings.weekStart === "monday" || timeSettings.weekStart === "sunday"
      ? { weekStart: timeSettings.weekStart }
      : {}),
    preload: booleanValue(spec.preload),
    annotations: { list: annotations },
    graphTooltip: spec.cursorSync === "Crosshair" ? 1 : spec.cursorSync === "Tooltip" ? 2 : 0,
    ...(spec.hideControlsInKiosk === true ? { hideControlsInKiosk: true } : {}),
  };
  if (Object.keys(timepicker).length > 0) output.timepicker = timepicker;
  if (layout.panels.length > 0) output.panels = layout.panels;
  const tags = stringArray(spec.tags, []);
  if (tags.length > 0) output.tags = tags;
  if (links.length > 0) output.links = links;
  if (variables.length > 0) output.templating = { list: variables };
  return output;
}
