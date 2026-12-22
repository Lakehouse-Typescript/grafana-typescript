import { randomUUID } from "node:crypto";

import { validateDashboardVariableSpec } from "./dashboard-variable-schema.js";
import { ResourceStoreError, type ResourceDefinition } from "./resource-store.js";

const dashboardGroup = "dashboard.grafana.app";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalid(field: string, message = `${field} does not match the Grafana resource schema`): never {
  throw new ResourceStoreError(422, "Invalid", message, { field });
}

function requiredRecord(value: unknown, field: string): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) {
    invalid(field, `${field} must be an object`);
  }
  return record;
}

function validateTimeSettings(value: unknown): void {
  const settings = requiredRecord(value, "spec.timeSettings");
  for (const key of ["from", "to", "autoRefresh", "nowDelay", "timezone"]) {
    if (settings[key] !== undefined && typeof settings[key] !== "string") {
      invalid(`spec.timeSettings.${key}`);
    }
  }
  if (
    settings.autoRefreshIntervals !== undefined &&
    (!Array.isArray(settings.autoRefreshIntervals) || settings.autoRefreshIntervals.some((item) => typeof item !== "string"))
  ) {
    invalid("spec.timeSettings.autoRefreshIntervals");
  }
  if (settings.hideTimepicker !== undefined && typeof settings.hideTimepicker !== "boolean") {
    invalid("spec.timeSettings.hideTimepicker");
  }
  if (settings.fiscalYearStartMonth !== undefined && !Number.isInteger(settings.fiscalYearStartMonth)) {
    invalid("spec.timeSettings.fiscalYearStartMonth");
  }
  if (
    settings.weekStart !== undefined &&
    settings.weekStart !== "saturday" && settings.weekStart !== "monday" && settings.weekStart !== "sunday"
  ) {
    invalid("spec.timeSettings.weekStart");
  }
  if (settings.quickRanges !== undefined) {
    if (!Array.isArray(settings.quickRanges)) {
      invalid("spec.timeSettings.quickRanges");
    }
    for (const [index, rangeValue] of settings.quickRanges.entries()) {
      const range = asRecord(rangeValue);
      if (!range || ["display", "from", "to"].some((key) => range[key] !== undefined && typeof range[key] !== "string")) {
        invalid(`spec.timeSettings.quickRanges[${index}]`);
      }
    }
  }
}

function validateStringMap(value: unknown, field: string): void {
  const record = asRecord(value);
  if (!record || Object.values(record).some((entry) => typeof entry !== "string")) {
    invalid(field);
  }
}

type NotebookFieldValidator = (value: unknown, field: string) => void;

function validateObjectFields(
  value: unknown,
  field: string,
  properties: Readonly<Record<string, NotebookFieldValidator>>,
  required: readonly string[] = [],
): void {
  const record = requiredRecord(value, field);
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      invalid(`${field}.${key}`);
    }
  }
  for (const [key, entry] of Object.entries(record)) {
    if (!Object.hasOwn(properties, key)) {
      invalid(`${field}.${key}`);
    }
    const validator = properties[key];
    if (!validator) {
      invalid(`${field}.${key}`);
    }
    validator(entry, `${field}.${key}`);
  }
}

function validateNumber(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    invalid(field);
  }
}

function validateInt32(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < -2_147_483_648 || value > 2_147_483_647) {
    invalid(field);
  }
}

function validateNotebookValueMappingResult(value: unknown, field: string): void {
  validateObjectFields(value, field, {
    text: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    color: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    icon: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    index: validateInt32,
  });
}

function validateNotebookValueMapping(value: unknown, field: string): void {
  const mapping = asRecord(value);
  if (!mapping || typeof mapping.type !== "string") {
    invalid(field);
  }
  if (mapping.type === "value") {
    const options = asRecord(mapping.options);
    if (!options) {
      invalid(`${field}.options`);
    }
    for (const [key, result] of Object.entries(options)) {
      validateNotebookValueMappingResult(result, `${field}.options.${key}`);
    }
    validateObjectFields(mapping, field, {
      type: (entry, entryField) => { if (entry !== "value") invalid(entryField); },
      options: (entry, entryField) => { if (!asRecord(entry)) invalid(entryField); },
    }, ["type", "options"]);
    return;
  }
  if (mapping.type === "range") {
    validateObjectFields(mapping.options, `${field}.options`, {
      from: (entry, entryField) => { if (entry !== null) validateNumber(entry, entryField); },
      to: (entry, entryField) => { if (entry !== null) validateNumber(entry, entryField); },
      result: validateNotebookValueMappingResult,
    }, ["from", "to", "result"]);
    validateObjectFields(mapping, field, {
      type: (entry, entryField) => { if (entry !== "range") invalid(entryField); },
      options: (entry, entryField) => { requiredRecord(entry, entryField); },
    }, ["type", "options"]);
    return;
  }
  if (mapping.type === "regex") {
    validateObjectFields(mapping.options, `${field}.options`, {
      pattern: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
      result: validateNotebookValueMappingResult,
    }, ["pattern", "result"]);
    validateObjectFields(mapping, field, {
      type: (entry, entryField) => { if (entry !== "regex") invalid(entryField); },
      options: (entry, entryField) => { requiredRecord(entry, entryField); },
    }, ["type", "options"]);
    return;
  }
  if (mapping.type === "special") {
    validateObjectFields(mapping.options, `${field}.options`, {
      match: (entry, entryField) => {
        if (typeof entry !== "string" || !["true", "false", "null", "nan", "null+nan", "empty"].includes(entry)) {
          invalid(entryField);
        }
      },
      result: validateNotebookValueMappingResult,
    }, ["match", "result"]);
    validateObjectFields(mapping, field, {
      type: (entry, entryField) => { if (entry !== "special") invalid(entryField); },
      options: (entry, entryField) => { requiredRecord(entry, entryField); },
    }, ["type", "options"]);
    return;
  }
  invalid(`${field}.type`);
}

function validateNotebookThreshold(value: unknown, field: string): void {
  validateObjectFields(value, field, {
    value: (entry, entryField) => { if (entry !== null) validateNumber(entry, entryField); },
    valueExpr: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    color: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
  }, ["value", "color"]);
}

function validateNotebookThresholds(value: unknown, field: string): void {
  validateObjectFields(value, field, {
    mode: (entry, entryField) => {
      if (entry !== "absolute" && entry !== "percentage") invalid(entryField);
    },
    steps: (entry, entryField) => {
      if (!Array.isArray(entry)) invalid(entryField);
      for (const [index, step] of entry.entries()) validateNotebookThreshold(step, `${entryField}[${index}]`);
    },
  }, ["mode", "steps"]);
}

function validateNotebookFieldColor(value: unknown, field: string): void {
  validateObjectFields(value, field, {
    mode: (entry, entryField) => {
      const modes = [
        "thresholds", "palette-classic", "palette-classic-by-name", "palette-colorblind", "palette-categorical-next",
        "palette-categorical-next-2", "palette-categorical-next-3", "continuous-viridis", "continuous-magma",
        "continuous-plasma", "continuous-inferno", "continuous-cividis", "continuous-GrYlRd", "continuous-RdYlGr",
        "continuous-BlYlRd", "continuous-YlRd", "continuous-BlPu", "continuous-YlBl", "continuous-blues",
        "continuous-reds", "continuous-greens", "continuous-purples", "fixed", "shades", "gradient",
      ];
      if (typeof entry !== "string" || !modes.includes(entry)) invalid(entryField);
    },
    fixedColor: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    gradientColorTo: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    seriesBy: (entry, entryField) => {
      if (entry !== "min" && entry !== "max" && entry !== "last") invalid(entryField);
    },
    reverse: (entry, entryField) => { if (typeof entry !== "boolean") invalid(entryField); },
    assignment: (entry, entryField) => {
      if (entry !== "seriesIndex" && entry !== "seriesName" && entry !== "value") invalid(entryField);
    },
  }, ["mode"]);
}

function validateNotebookActionVariable(value: unknown, field: string): void {
  validateObjectFields(value, field, {
    key: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    name: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    type: (entry, entryField) => { if (entry !== "string") invalid(entryField); },
  }, ["key", "name", "type"]);
}

function validateNotebookFetchOptions(value: unknown, field: string, requireDatasourceUid: boolean): void {
  const properties: Record<string, NotebookFieldValidator> = {
    method: (entry, entryField) => {
      if (typeof entry !== "string" || !["GET", "PUT", "POST", "DELETE", "PATCH"].includes(entry)) invalid(entryField);
    },
    url: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    body: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    queryParams: (entry, entryField) => {
      if (!Array.isArray(entry) || entry.some((pair) => !Array.isArray(pair) || pair.some((part) => typeof part !== "string"))) {
        invalid(entryField);
      }
    },
    headers: (entry, entryField) => {
      if (!Array.isArray(entry) || entry.some((pair) => !Array.isArray(pair) || pair.some((part) => typeof part !== "string"))) {
        invalid(entryField);
      }
    },
  };
  if (requireDatasourceUid) {
    properties.datasourceUid = (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); };
  }
  validateObjectFields(value, field, properties, ["method", "url", ...(requireDatasourceUid ? ["datasourceUid"] : [])]);
}

function validateNotebookAction(value: unknown, field: string): void {
  validateObjectFields(value, field, {
    type: (entry, entryField) => {
      if (entry !== "fetch" && entry !== "infinity") invalid(entryField);
    },
    title: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    fetch: (entry, entryField) => validateNotebookFetchOptions(entry, entryField, false),
    infinity: (entry, entryField) => validateNotebookFetchOptions(entry, entryField, true),
    confirmation: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    oneClick: (entry, entryField) => { if (typeof entry !== "boolean") invalid(entryField); },
    variables: (entry, entryField) => {
      if (!Array.isArray(entry)) invalid(entryField);
      for (const [index, variable] of entry.entries()) validateNotebookActionVariable(variable, `${entryField}[${index}]`);
    },
    style: (entry, entryField) => {
      validateObjectFields(entry, entryField, {
        backgroundColor: (backgroundColor, backgroundColorField) => {
          if (typeof backgroundColor !== "string") invalid(backgroundColorField);
        },
      });
    },
  }, ["type", "title"]);
}

function validateNotebookFieldConfig(value: unknown, field: string): void {
  validateObjectFields(value, field, {
    displayName: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    displayNameFromDS: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    description: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    path: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    writeable: (entry, entryField) => { if (typeof entry !== "boolean") invalid(entryField); },
    filterable: (entry, entryField) => { if (typeof entry !== "boolean") invalid(entryField); },
    unit: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    decimals: validateNumber,
    min: validateNumber,
    max: validateNumber,
    mappings: (entry, entryField) => {
      if (!Array.isArray(entry)) invalid(entryField);
      for (const [index, mapping] of entry.entries()) validateNotebookValueMapping(mapping, `${entryField}[${index}]`);
    },
    thresholds: validateNotebookThresholds,
    color: validateNotebookFieldColor,
    links: (entry, entryField) => {
      if (!Array.isArray(entry)) invalid(entryField);
      for (const [index, linkValue] of entry.entries()) {
        validateObjectFields(linkValue, `${entryField}[${index}]`, {
          title: (title, titleField) => { if (typeof title !== "string") invalid(titleField); },
          url: (url, urlField) => { if (typeof url !== "string") invalid(urlField); },
          targetBlank: (targetBlank, targetBlankField) => { if (typeof targetBlank !== "boolean") invalid(targetBlankField); },
        }, ["title", "url"]);
      }
    },
    actions: (entry, entryField) => {
      if (!Array.isArray(entry)) invalid(entryField);
      for (const [index, action] of entry.entries()) validateNotebookAction(action, `${entryField}[${index}]`);
    },
    noValue: (entry, entryField) => { if (typeof entry !== "string") invalid(entryField); },
    custom: (entry, entryField) => { requiredRecord(entry, entryField); },
    fieldMinMax: (entry, entryField) => { if (typeof entry !== "boolean") invalid(entryField); },
    nullValueMode: (entry, entryField) => {
      if (entry !== "null" && entry !== "connected" && entry !== "null as zero") invalid(entryField);
    },
    varMappings: validateStringMap,
  });
}

function validateDatasourceReference(value: unknown, field: string): void {
  const datasource = asRecord(value);
  if (!datasource || (datasource.name !== undefined && typeof datasource.name !== "string")) {
    invalid(field);
  }
}

function validateMatcherConfig(value: unknown, field: string): void {
  const matcher = asRecord(value);
  if (
    !matcher ||
    (matcher.id !== undefined && typeof matcher.id !== "string") ||
    (matcher.scope !== undefined && !["series", "nested", "annotation", "exemplar"].includes(matcher.scope as string))
  ) {
    invalid(field);
  }
}

function validateDynamicConfigValue(value: unknown, field: string): void {
  const configValue = asRecord(value);
  if (!configValue || (configValue.id !== undefined && typeof configValue.id !== "string")) {
    invalid(field);
  }
}

function validateDataQuery(value: unknown, field: string): void {
  const query = asRecord(value);
  const spec = asRecord(query?.spec);
  if (!query || query.kind !== "DataQuery" || typeof query.group !== "string" ||
      (query.version !== undefined && typeof query.version !== "string") || !spec) {
    invalid(field);
  }
  if (query.labels !== undefined) {
    validateStringMap(query.labels, `${field}.labels`);
  }
  if (query.datasource !== undefined) {
    validateDatasourceReference(query.datasource, `${field}.datasource`);
  }
}

function validateNotebookPanelSpec(spec: Record<string, unknown>, field: string): void {
  if (typeof spec.id !== "number" || typeof spec.title !== "string" || !Array.isArray(spec.links)) {
    invalid(field);
  }
  for (const [index, value] of spec.links.entries()) {
    const link = asRecord(value);
    if (!link || typeof link.title !== "string" || typeof link.url !== "string" ||
        (link.targetBlank !== undefined && typeof link.targetBlank !== "boolean")) {
      invalid(`${field}.links[${index}]`);
    }
  }
  for (const key of ["description", "subtitle"]) {
    if (spec[key] !== undefined && typeof spec[key] !== "string") {
      invalid(`${field}.${key}`);
    }
  }
  if (spec.transparent !== undefined && typeof spec.transparent !== "boolean") {
    invalid(`${field}.transparent`);
  }

  const data = asRecord(spec.data);
  const dataSpec = asRecord(data?.spec);
  if (!data || data.kind !== "QueryGroup" || !dataSpec || !Array.isArray(dataSpec.queries) ||
      !Array.isArray(dataSpec.transformations) || !asRecord(dataSpec.queryOptions)) {
    invalid(`${field}.data`);
  }
  for (const [index, value] of dataSpec.queries.entries()) {
    const query = asRecord(value);
    const querySpec = asRecord(query?.spec);
    if (!query || query.kind !== "PanelQuery" || !querySpec || typeof querySpec.hidden !== "boolean") {
      invalid(`${field}.data.spec.queries[${index}]`);
    }
    if (querySpec.refId !== undefined && typeof querySpec.refId !== "string") {
      invalid(`${field}.data.spec.queries[${index}].spec.refId`);
    }
    validateDataQuery(querySpec.query, `${field}.data.spec.queries[${index}].spec.query`);
  }
  for (const [index, value] of dataSpec.transformations.entries()) {
    const transformation = asRecord(value);
    const transformationSpec = asRecord(transformation?.spec);
    if (!transformation || transformation.kind !== "Transformation" || typeof transformation.group !== "string" ||
        !transformationSpec || !Object.hasOwn(transformationSpec, "options")) {
      invalid(`${field}.data.spec.transformations[${index}]`);
    }
    if (
      (transformationSpec.refId !== undefined && typeof transformationSpec.refId !== "string") ||
      (transformationSpec.disabled !== undefined && typeof transformationSpec.disabled !== "boolean") ||
      (transformationSpec.topic !== undefined && !["series", "annotations", "alertStates"].includes(transformationSpec.topic as string))
    ) {
      invalid(`${field}.data.spec.transformations[${index}].spec`);
    }
    if (transformationSpec.filter !== undefined) {
      validateMatcherConfig(transformationSpec.filter, `${field}.data.spec.transformations[${index}].spec.filter`);
    }
  }
  const queryOptions = asRecord(dataSpec.queryOptions)!;
  for (const key of ["timeFrom", "timeTo", "timeShift", "interval", "cacheTimeout", "timeCompare"]) {
    if (queryOptions[key] !== undefined && typeof queryOptions[key] !== "string") {
      invalid(`${field}.data.spec.queryOptions.${key}`);
    }
  }
  for (const key of ["maxDataPoints", "queryCachingTTL"]) {
    if (queryOptions[key] !== undefined && !Number.isInteger(queryOptions[key])) {
      invalid(`${field}.data.spec.queryOptions.${key}`);
    }
  }
  if (queryOptions.hideTimeOverride !== undefined && typeof queryOptions.hideTimeOverride !== "boolean") {
    invalid(`${field}.data.spec.queryOptions.hideTimeOverride`);
  }

  const vizConfig = asRecord(spec.vizConfig);
  const vizConfigSpec = asRecord(vizConfig?.spec);
  const fieldConfig = asRecord(vizConfigSpec?.fieldConfig);
  if (!vizConfig || vizConfig.kind !== "VizConfig" || typeof vizConfig.group !== "string" ||
      typeof vizConfig.version !== "string" || !vizConfigSpec || !asRecord(vizConfigSpec.options) ||
      !fieldConfig || !asRecord(fieldConfig.defaults) || !Array.isArray(fieldConfig.overrides)) {
    invalid(`${field}.vizConfig`);
  }
  validateNotebookFieldConfig(fieldConfig.defaults, `${field}.vizConfig.spec.fieldConfig.defaults`);
  for (const [index, value] of fieldConfig.overrides.entries()) {
    const override = asRecord(value);
    const matcher = asRecord(override?.matcher);
    if (!override || !matcher || (override.__systemRef !== undefined && typeof override.__systemRef !== "string") ||
        !Array.isArray(override.properties)) {
      invalid(`${field}.vizConfig.spec.fieldConfig.overrides[${index}]`);
    }
    validateMatcherConfig(matcher, `${field}.vizConfig.spec.fieldConfig.overrides[${index}].matcher`);
    for (const [propertyIndex, property] of override.properties.entries()) {
      validateDynamicConfigValue(property, `${field}.vizConfig.spec.fieldConfig.overrides[${index}].properties[${propertyIndex}]`);
    }
  }
  if (spec.annotations !== undefined) {
    if (!Array.isArray(spec.annotations)) {
      invalid(`${field}.annotations`);
    }
    for (const [index, value] of spec.annotations.entries()) {
      const annotation = asRecord(value);
      const annotationSpec = asRecord(annotation?.spec);
      if (!annotation || annotation.kind !== "AnnotationQuery" || !annotationSpec ||
          typeof annotationSpec.enable !== "boolean" || typeof annotationSpec.hide !== "boolean" ||
          typeof annotationSpec.iconColor !== "string" || typeof annotationSpec.name !== "string") {
        invalid(`${field}.annotations[${index}]`);
      }
      validateDataQuery(annotationSpec.query, `${field}.annotations[${index}].spec.query`);
      if (annotationSpec.builtIn !== undefined && typeof annotationSpec.builtIn !== "boolean") {
        invalid(`${field}.annotations[${index}].spec.builtIn`);
      }
      if (annotationSpec.placement !== undefined && annotationSpec.placement !== "inControlsMenu") {
        invalid(`${field}.annotations[${index}].spec.placement`);
      }
      if (annotationSpec.filter !== undefined) {
        const filter = asRecord(annotationSpec.filter);
        if (!filter || !Array.isArray(filter.ids) || filter.ids.some((id) => typeof id !== "number") ||
            (filter.exclude !== undefined && typeof filter.exclude !== "boolean")) {
          invalid(`${field}.annotations[${index}].spec.filter`);
        }
      }
      if (annotationSpec.mappings !== undefined) {
        const mappings = asRecord(annotationSpec.mappings);
        if (!mappings) {
          invalid(`${field}.annotations[${index}].spec.mappings`);
        }
        for (const [key, mappingValue] of Object.entries(mappings)) {
          const mapping = asRecord(mappingValue);
          if (!mapping ||
              (mapping.source !== undefined && !["field", "text", "skip"].includes(mapping.source as string)) ||
              (mapping.value !== undefined && typeof mapping.value !== "string") ||
              (mapping.regex !== undefined && typeof mapping.regex !== "string")) {
            invalid(`${field}.annotations[${index}].spec.mappings.${key}`);
          }
        }
      }
      if (annotationSpec.legacyOptions !== undefined && !asRecord(annotationSpec.legacyOptions)) {
        invalid(`${field}.annotations[${index}].spec.legacyOptions`);
      }
    }
  }
}

function validateNotebookElement(name: string, value: unknown): void {
  const element = asRecord(value);
  const spec = asRecord(element?.spec);
  if (!element || !spec) {
    invalid(`spec.elements.${name}`);
  }
  if (element.kind === "Cell") {
    const content = asRecord(spec.content);
    const contentSpec = asRecord(content?.spec);
    if (!content || !contentSpec) {
      invalid(`spec.elements.${name}.spec.content`);
    }
    if (content.kind === "Markdown") {
      if (typeof contentSpec.text !== "string") {
        invalid(`spec.elements.${name}.spec.content.spec.text`);
      }
      return;
    }
    if (content.kind === "Code") {
      if (typeof contentSpec.language !== "string" || typeof contentSpec.code !== "string") {
        invalid(`spec.elements.${name}.spec.content.spec`);
      }
      if (contentSpec.highlight !== undefined && (!Array.isArray(contentSpec.highlight) || contentSpec.highlight.some((line) => !Number.isInteger(line)))) {
        invalid(`spec.elements.${name}.spec.content.spec.highlight`);
      }
      if (contentSpec.annotation !== undefined && typeof contentSpec.annotation !== "string") {
        invalid(`spec.elements.${name}.spec.content.spec.annotation`);
      }
      return;
    }
    invalid(`spec.elements.${name}.spec.content.kind`);
  }
  if (element.kind === "Panel") {
    validateNotebookPanelSpec(spec, `spec.elements.${name}.spec`);
    return;
  }
  if (element.kind === "LibraryPanel") {
    const libraryPanel = asRecord(spec.libraryPanel);
    if (typeof spec.id !== "number" || typeof spec.title !== "string" ||
        !libraryPanel || typeof libraryPanel.name !== "string" || typeof libraryPanel.uid !== "string") {
      invalid(`spec.elements.${name}.spec`);
    }
    return;
  }
  invalid(`spec.elements.${name}.kind`);
}

export function validateNotebookSpec(spec: Record<string, unknown>): void {
  if (typeof spec.title !== "string") {
    invalid("spec.title");
  }
  if (spec.description !== undefined && typeof spec.description !== "string") {
    invalid("spec.description");
  }
  if (spec.tags !== undefined && (!Array.isArray(spec.tags) || spec.tags.some((tag) => typeof tag !== "string"))) {
    invalid("spec.tags");
  }
  validateTimeSettings(spec.timeSettings);

  const elements = requiredRecord(spec.elements, "spec.elements");
  for (const [name, element] of Object.entries(elements)) {
    validateNotebookElement(name, element);
  }

  const layout = asRecord(spec.layout);
  const layoutSpec = asRecord(layout?.spec);
  if (!layout || layout.kind !== "NotebookLayout" || !layoutSpec || !Array.isArray(layoutSpec.cells)) {
    invalid("spec.layout");
  }
  const itemIds = new Set<string>();
  for (const [index, cellValue] of layoutSpec.cells.entries()) {
    const cell = asRecord(cellValue);
    const cellSpec = asRecord(cell?.spec);
    const elementReference = asRecord(cellSpec?.element);
    if (
      !cell || cell.kind !== "NotebookLayoutItem" || !cellSpec ||
      !elementReference || elementReference.kind !== "ElementReference" ||
      typeof elementReference.name !== "string" || !Object.hasOwn(elements, elementReference.name) ||
      (cellSpec.source !== "assistant" && cellSpec.source !== "user") ||
      (cellSpec.collapsed !== undefined && typeof cellSpec.collapsed !== "boolean")
    ) {
      invalid(`spec.layout.spec.cells[${index}]`);
    }
    if (cellSpec.id !== undefined) {
      if (typeof cellSpec.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cellSpec.id)) {
        invalid(`spec.layout.spec.cells[${index}].spec.id`);
      }
      if (itemIds.has(cellSpec.id)) {
        invalid(`spec.layout.spec.cells[${index}].spec.id`, "Notebook layout item IDs must be unique");
      }
      itemIds.add(cellSpec.id);
    }
  }
}

function prepareNotebookSpec(spec: Record<string, unknown>): Record<string, unknown> {
  const layout = asRecord(spec.layout);
  const layoutSpec = asRecord(layout?.spec);
  if (!layout || !layoutSpec || !Array.isArray(layoutSpec.cells)) {
    return spec;
  }
  return {
    ...spec,
    layout: {
      ...layout,
      spec: {
        ...layoutSpec,
        cells: layoutSpec.cells.map((value) => {
          const cell = asRecord(value);
          const cellSpec = asRecord(cell?.spec);
          if (!cell || !cellSpec || cellSpec.id !== undefined) {
            return value;
          }
          return { ...cell, spec: { ...cellSpec, id: randomUUID() } };
        }),
      },
    },
  };
}

function derivedVariableName(spec: Record<string, unknown>, annotations: Record<string, string>): string | undefined {
  const variableSpec = asRecord(spec.spec);
  if (typeof variableSpec?.name !== "string") {
    return undefined;
  }
  const folder = annotations["grafana.app/folder"];
  return folder ? `${variableSpec.name}--${folder}` : variableSpec.name;
}

function validateResourceIdentity(body: Record<string, unknown>, definition: ResourceDefinition): void {
  if (body.apiVersion !== `${definition.group}/${definition.version}` || body.kind !== definition.kind) {
    throw new ResourceStoreError(400, "Invalid", `apiVersion and kind must identify ${definition.kind}`, {
      apiVersion: `${definition.group}/${definition.version}`,
      kind: definition.kind,
    });
  }
}

export const notebookDefinition: ResourceDefinition = {
  group: dashboardGroup,
  version: "v2beta1",
  resource: "notebooks",
  kind: "Notebook",
  searchableFields: { title: "spec.title", description: "spec.description", tags: "spec.tags" },
  defaultSearchField: "title",
  validateSpec: validateNotebookSpec,
  prepareSpec: prepareNotebookSpec,
};

const variableBaseDefinition: Omit<ResourceDefinition, "version"> = {
  group: dashboardGroup,
  resource: "variables",
  kind: "Variable",
  maxNameLength: 253,
  namePattern: /^[A-Za-z0-9_.-]+$/,
  selectableFields: ["spec.spec.name"],
  searchableFields: { title: "spec.spec.name", description: "spec.spec.description" },
  defaultSearchField: "title",
  deriveName: derivedVariableName,
  validateSpec: validateDashboardVariableSpec,
};

export const variableV2beta1Definition: ResourceDefinition = { ...variableBaseDefinition, version: "v2beta1" };
export const variableV2Definition: ResourceDefinition = { ...variableBaseDefinition, version: "v2" };
export const variableDefinitions = [variableV2beta1Definition, variableV2Definition] as const;

export function isNotebookDefinition(definition: ResourceDefinition): boolean {
  return definition.group === notebookDefinition.group && definition.resource === notebookDefinition.resource;
}

export function isVariableDefinition(definition: ResourceDefinition): boolean {
  return definition.group === variableV2Definition.group && definition.resource === variableV2Definition.resource;
}

export function validateNotebookResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
  validateResourceIdentity(body, definition);
  validateNotebookSpec(requiredRecord(body.spec, "spec"));
}

export function validateVariableResourceBody(body: Record<string, unknown>, definition: ResourceDefinition): void {
  validateResourceIdentity(body, definition);
  const spec = requiredRecord(body.spec, "spec");
  validateDashboardVariableSpec(spec);
  const metadata = asRecord(body.metadata);
  if (!metadata) {
    return;
  }
  if (metadata.generateName !== undefined) {
    invalid("metadata.generateName", "metadata.generateName is not supported for variables");
  }
  const annotations = asRecord(metadata.annotations);
  const folder = annotations?.["grafana.app/folder"];
  if (folder !== undefined && typeof folder !== "string") {
    invalid("metadata.annotations.grafana.app/folder", "metadata.annotations.grafana.app/folder must be a string");
  }
  const expectedName = derivedVariableName(spec, typeof folder === "string" ? { "grafana.app/folder": folder } : {});
  if (typeof metadata.name === "string" && metadata.name !== expectedName) {
    invalid("metadata.name", "metadata.name must match spec.spec.name and folder scope");
  }
}
