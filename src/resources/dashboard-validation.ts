import { ResourceStoreError } from "./resource-store.js";

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function invalidDashboardField(field: string): never {
  throw new ResourceStoreError(422, "Invalid", `${field} does not match the dashboard schema`, { field });
}

interface DashboardDuplicateEntry {
  value: string | number;
  field: string;
}

function validateElementReference(value: unknown, field: string, references: DashboardDuplicateEntry[]): void {
  const reference = asRecord(value);
  if (
    !reference ||
    reference.kind !== "ElementReference" ||
    typeof reference.name !== "string"
  ) {
    invalidDashboardField(field);
  }
  references.push({ value: reference.name, field: `${field}.name` });
}

function validateLayout(value: unknown, field: string, references: DashboardDuplicateEntry[]): void {
  const layout = asRecord(value);
  const layoutSpec = asRecord(layout?.spec);
  if (!layout || !layoutSpec) {
    invalidDashboardField(field);
  }

  if (layout.kind === "GridLayout") {
    if (!Array.isArray(layoutSpec.items)) {
      invalidDashboardField(`${field}.spec.items`);
    }
    for (const [index, item] of layoutSpec.items.entries()) {
      const gridItem = asRecord(item);
      const itemSpec = asRecord(gridItem?.spec);
      if (
        !gridItem ||
        gridItem.kind !== "GridLayoutItem" ||
        !itemSpec ||
        !Number.isInteger(itemSpec.x) ||
        !Number.isInteger(itemSpec.y) ||
        !Number.isInteger(itemSpec.width) ||
        !Number.isInteger(itemSpec.height)
      ) {
        invalidDashboardField(`${field}.spec.items[${index}]`);
      }
      validateElementReference(itemSpec.element, `${field}.spec.items[${index}].spec.element`, references);
    }
    return;
  }

  if (layout.kind === "AutoGridLayout") {
    for (const [key, values] of [
      ["columnWidthMode", ["narrow", "standard", "wide", "custom"]],
      ["rowHeightMode", ["short", "standard", "tall", "custom"]],
      ["minHeightMode", ["none", "short", "standard", "tall", "custom"]],
      ["maxHeightMode", ["unlimited", "short", "standard", "tall", "custom"]],
    ] as const) {
      if (layoutSpec[key] !== undefined && !values.includes(layoutSpec[key] as never)) {
        invalidDashboardField(`${field}.spec.${key}`);
      }
    }
    for (const key of ["maxColumnCount", "columnWidth", "rowHeight", "minHeight", "maxHeight"]) {
      if (layoutSpec[key] !== undefined && typeof layoutSpec[key] !== "number") {
        invalidDashboardField(`${field}.spec.${key}`);
      }
    }
    for (const key of ["fillScreen", "fitContent", "matchRowHeights"]) {
      if (layoutSpec[key] !== undefined && typeof layoutSpec[key] !== "boolean") {
        invalidDashboardField(`${field}.spec.${key}`);
      }
    }
    if (!Array.isArray(layoutSpec.items)) {
      invalidDashboardField(`${field}.spec.items`);
    }
    for (const [index, item] of layoutSpec.items.entries()) {
      const gridItem = asRecord(item);
      const itemSpec = asRecord(gridItem?.spec);
      if (!gridItem || gridItem.kind !== "AutoGridLayoutItem" || !itemSpec) {
        invalidDashboardField(`${field}.spec.items[${index}]`);
      }
      if (itemSpec.fitContent !== undefined && typeof itemSpec.fitContent !== "boolean") {
        invalidDashboardField(`${field}.spec.items[${index}].spec.fitContent`);
      }
      validateElementReference(itemSpec.element, `${field}.spec.items[${index}].spec.element`, references);
    }
    return;
  }

  if (layout.kind === "RowsLayout") {
    if (!Array.isArray(layoutSpec.rows)) {
      invalidDashboardField(`${field}.spec.rows`);
    }
    for (const [index, row] of layoutSpec.rows.entries()) {
      const rowValue = asRecord(row);
      const rowSpec = asRecord(rowValue?.spec);
      if (!rowValue || rowValue.kind !== "RowsLayoutRow" || !rowSpec) {
        invalidDashboardField(`${field}.spec.rows[${index}]`);
      }
      validateLayout(rowSpec.layout, `${field}.spec.rows[${index}].spec.layout`, references);
    }
    return;
  }

  if (layout.kind === "TabsLayout") {
    if (!Array.isArray(layoutSpec.tabs)) {
      invalidDashboardField(`${field}.spec.tabs`);
    }
    for (const [index, tab] of layoutSpec.tabs.entries()) {
      const tabValue = asRecord(tab);
      const tabSpec = asRecord(tabValue?.spec);
      if (!tabValue || tabValue.kind !== "TabsLayoutTab" || !tabSpec) {
        invalidDashboardField(`${field}.spec.tabs[${index}]`);
      }
      validateLayout(tabSpec.layout, `${field}.spec.tabs[${index}].spec.layout`, references);
    }
    return;
  }

  invalidDashboardField(field);
}

function duplicateEntries(entries: DashboardDuplicateEntry[]): DashboardDuplicateEntry[] {
  const seen = new Set<string | number>();
  const duplicates: DashboardDuplicateEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.value)) {
      duplicates.push(entry);
    } else {
      seen.add(entry.value);
    }
  }
  return duplicates;
}

function layoutReferenceEntries(value: unknown): DashboardDuplicateEntry[] {
  const entries: DashboardDuplicateEntry[] = [];
  const visit = (layoutValue: unknown): void => {
    const layout = asRecord(layoutValue);
    const layoutSpec = asRecord(layout?.spec);
    if (!layout || !layoutSpec) {
      return;
    }
    if (layout.kind === "GridLayout" || layout.kind === "AutoGridLayout") {
      const items = layoutSpec.items;
      if (!Array.isArray(items)) {
        return;
      }
      for (const item of items) {
        const spec = asRecord(asRecord(item)?.spec);
        const reference = asRecord(spec?.element);
        if (typeof reference?.name === "string") {
          entries.push({ value: reference.name, field: "" });
        }
      }
      return;
    }
    const childCollection = layout.kind === "RowsLayout" ? layoutSpec.rows : layout.kind === "TabsLayout" ? layoutSpec.tabs : undefined;
    if (!Array.isArray(childCollection)) {
      return;
    }
    for (const child of childCollection) {
      visit(asRecord(asRecord(child)?.spec)?.layout);
    }
  };
  visit(value);
  return entries;
}

function panelIdEntries(value: unknown): DashboardDuplicateEntry[] {
  const elements = asRecord(value);
  if (!elements) {
    return [];
  }
  const entries: DashboardDuplicateEntry[] = [];
  for (const name of Object.keys(elements).sort()) {
    const element = asRecord(elements[name]);
    const spec = asRecord(element?.spec);
    if ((element?.kind === "Panel" || element?.kind === "LibraryPanel") && typeof spec?.id === "number") {
      entries.push({ value: spec.id, field: `spec.elements.${name}.spec.id` });
    }
  }
  return entries;
}

function assertNoNewDashboardDuplicates(
  entries: DashboardDuplicateEntry[],
  previousEntries: DashboardDuplicateEntry[],
): void {
  const allowed = new Map<string | number, number>();
  for (const entry of duplicateEntries(previousEntries)) {
    allowed.set(entry.value, (allowed.get(entry.value) ?? 0) + 1);
  }
  for (const entry of duplicateEntries(entries)) {
    const existingCount = allowed.get(entry.value) ?? 0;
    if (existingCount > 0) {
      allowed.set(entry.value, existingCount - 1);
      continue;
    }
    throw new ResourceStoreError(422, "Invalid", `${entry.field} duplicates an existing dashboard value`, {
      field: entry.field,
      value: entry.value,
    });
  }
}

function validateDataQuery(value: unknown, field: string): void {
  const query = asRecord(value);
  if (
    !query ||
    query.kind !== "DataQuery" ||
    typeof query.group !== "string" ||
    (query.version !== undefined && typeof query.version !== "string") ||
    !asRecord(query.spec)
  ) {
    invalidDashboardField(field);
  }
}

function validatePanelSpec(value: Record<string, unknown>, field: string): void {
  if (typeof value.id !== "number") {
    invalidDashboardField(`${field}.id`);
  }
  if (typeof value.title !== "string") {
    invalidDashboardField(`${field}.title`);
  }
  if (!Array.isArray(value.links)) {
    invalidDashboardField(`${field}.links`);
  }
  for (const [index, link] of value.links.entries()) {
    const item = asRecord(link);
    if (
      !item ||
      typeof item.title !== "string" ||
      typeof item.url !== "string" ||
      (item.targetBlank !== undefined && typeof item.targetBlank !== "boolean")
    ) {
      invalidDashboardField(`${field}.links[${index}]`);
    }
  }

  const data = asRecord(value.data);
  const dataSpec = asRecord(data?.spec);
  if (!data || data.kind !== "QueryGroup" || !dataSpec) {
    invalidDashboardField(`${field}.data`);
  }
  if (!Array.isArray(dataSpec.queries)) {
    invalidDashboardField(`${field}.data.spec.queries`);
  }
  for (const [index, query] of dataSpec.queries.entries()) {
    const item = asRecord(query);
    const querySpec = asRecord(item?.spec);
    if (!item || item.kind !== "PanelQuery" || !querySpec || typeof querySpec.hidden !== "boolean") {
      invalidDashboardField(`${field}.data.spec.queries[${index}]`);
    }
    if (querySpec.refId !== undefined && typeof querySpec.refId !== "string") {
      invalidDashboardField(`${field}.data.spec.queries[${index}].spec.refId`);
    }
    validateDataQuery(querySpec.query, `${field}.data.spec.queries[${index}].spec.query`);
  }
  if (!Array.isArray(dataSpec.transformations)) {
    invalidDashboardField(`${field}.data.spec.transformations`);
  }
  for (const [index, transformation] of dataSpec.transformations.entries()) {
    const item = asRecord(transformation);
    const transformationSpec = asRecord(item?.spec);
    if (
      !item ||
      item.kind !== "Transformation" ||
      typeof item.group !== "string" ||
      !transformationSpec ||
      !Object.hasOwn(transformationSpec, "options")
    ) {
      invalidDashboardField(`${field}.data.spec.transformations[${index}]`);
    }
  }
  const queryOptions = asRecord(dataSpec.queryOptions);
  if (!queryOptions) {
    invalidDashboardField(`${field}.data.spec.queryOptions`);
  }
  for (const key of ["timeFrom", "timeTo", "timeShift", "interval", "cacheTimeout", "timeCompare"]) {
    if (queryOptions[key] !== undefined && typeof queryOptions[key] !== "string") {
      invalidDashboardField(`${field}.data.spec.queryOptions.${key}`);
    }
  }
  for (const key of ["maxDataPoints", "queryCachingTTL"]) {
    if (queryOptions[key] !== undefined && !Number.isInteger(queryOptions[key])) {
      invalidDashboardField(`${field}.data.spec.queryOptions.${key}`);
    }
  }
  if (queryOptions.hideTimeOverride !== undefined && typeof queryOptions.hideTimeOverride !== "boolean") {
    invalidDashboardField(`${field}.data.spec.queryOptions.hideTimeOverride`);
  }

  const vizConfig = asRecord(value.vizConfig);
  const vizConfigSpec = asRecord(vizConfig?.spec);
  if (
    !vizConfig ||
    vizConfig.kind !== "VizConfig" ||
    typeof vizConfig.group !== "string" ||
    typeof vizConfig.version !== "string" ||
    !vizConfigSpec ||
    !asRecord(vizConfigSpec.options)
  ) {
    invalidDashboardField(`${field}.vizConfig`);
  }
  const fieldConfig = asRecord(vizConfigSpec.fieldConfig);
  if (!fieldConfig || !asRecord(fieldConfig.defaults) || !Array.isArray(fieldConfig.overrides)) {
    invalidDashboardField(`${field}.vizConfig.spec.fieldConfig`);
  }
  for (const [index, override] of fieldConfig.overrides.entries()) {
    const item = asRecord(override);
    const matcher = asRecord(item?.matcher);
    if (
      !item ||
      !matcher ||
      (matcher.id !== undefined && typeof matcher.id !== "string") ||
      (matcher.scope !== undefined && !["series", "nested", "annotation", "exemplar"].includes(matcher.scope as string)) ||
      !Array.isArray(item.properties)
    ) {
      invalidDashboardField(`${field}.vizConfig.spec.fieldConfig.overrides[${index}]`);
    }
  }
}

function validateLibraryPanelSpec(value: Record<string, unknown>, field: string): void {
  if (typeof value.id !== "number") {
    invalidDashboardField(`${field}.id`);
  }
  if (typeof value.title !== "string") {
    invalidDashboardField(`${field}.title`);
  }
  const libraryPanel = asRecord(value.libraryPanel);
  if (!libraryPanel || typeof libraryPanel.name !== "string" || typeof libraryPanel.uid !== "string") {
    invalidDashboardField(`${field}.libraryPanel`);
  }
}

function validateDashboardTimeSettings(value: Record<string, unknown>): void {
  for (const key of ["from", "to", "autoRefresh", "nowDelay", "timezone"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      invalidDashboardField(`spec.timeSettings.${key}`);
    }
  }
  if (
    value.autoRefreshIntervals !== undefined &&
    (!Array.isArray(value.autoRefreshIntervals) || value.autoRefreshIntervals.some((entry) => typeof entry !== "string"))
  ) {
    invalidDashboardField("spec.timeSettings.autoRefreshIntervals");
  }
  if (value.hideTimepicker !== undefined && typeof value.hideTimepicker !== "boolean") {
    invalidDashboardField("spec.timeSettings.hideTimepicker");
  }
  if (value.fiscalYearStartMonth !== undefined && !Number.isInteger(value.fiscalYearStartMonth)) {
    invalidDashboardField("spec.timeSettings.fiscalYearStartMonth");
  }
  if (
    value.weekStart !== undefined &&
    value.weekStart !== "saturday" &&
    value.weekStart !== "monday" &&
    value.weekStart !== "sunday"
  ) {
    invalidDashboardField("spec.timeSettings.weekStart");
  }
  if (value.quickRanges !== undefined) {
    if (!Array.isArray(value.quickRanges)) {
      invalidDashboardField("spec.timeSettings.quickRanges");
    }
    for (const [index, range] of value.quickRanges.entries()) {
      const item = asRecord(range);
      if (!item) {
        invalidDashboardField(`spec.timeSettings.quickRanges[${index}]`);
      }
      for (const key of ["display", "from", "to"]) {
        if (item[key] !== undefined && typeof item[key] !== "string") {
          invalidDashboardField(`spec.timeSettings.quickRanges[${index}].${key}`);
        }
      }
    }
  }
}

export function validateDashboard(body: Record<string, unknown>, previousSpec?: Record<string, unknown>): void {
  const spec = asRecord(body.spec);
  if (!spec) {
    throw new ResourceStoreError(422, "Invalid", "spec must be an object", { field: "spec" });
  }

  const requiredFields: Array<[string, (value: unknown) => boolean]> = [
    ["title", (value) => typeof value === "string"],
    ["annotations", (value) => value === undefined || Array.isArray(value)],
    ["cursorSync", (value) => value === undefined || value === "Off" || value === "Crosshair" || value === "Tooltip"],
    ["elements", (value) => value === undefined || asRecord(value) !== null],
    ["layout", (value) => asRecord(value) !== null],
    ["links", (value) => value === undefined || Array.isArray(value)],
    ["preload", (value) => value === undefined || typeof value === "boolean"],
    ["tags", (value) => value === undefined || (Array.isArray(value) && value.every((tag) => typeof tag === "string"))],
    ["timeSettings", (value) => asRecord(value) !== null],
    ["variables", (value) => value === undefined || Array.isArray(value)],
  ];
  for (const [field, isValid] of requiredFields) {
    if (!isValid(spec[field])) {
      throw new ResourceStoreError(422, "Invalid", `spec.${field} does not match the dashboard schema`, {
        field: `spec.${field}`,
      });
    }
  }

  if (spec.description !== undefined && typeof spec.description !== "string") {
    invalidDashboardField("spec.description");
  }
  for (const key of ["editable", "hideControlsInKiosk", "liveNow"]) {
    if (spec[key] !== undefined && typeof spec[key] !== "boolean") {
      invalidDashboardField(`spec.${key}`);
    }
  }
  if (
    spec.revision !== undefined &&
    (!Number.isInteger(spec.revision) || (spec.revision as number) < 0 || (spec.revision as number) > 65_535)
  ) {
    invalidDashboardField("spec.revision");
  }
  if (spec.prompts !== undefined) {
    if (!Array.isArray(spec.prompts)) {
      invalidDashboardField("spec.prompts");
    }
    for (const [index, prompt] of spec.prompts.entries()) {
      const item = asRecord(prompt);
      if (
        !item ||
        typeof item.text !== "string" ||
        (item.title !== undefined && typeof item.title !== "string") ||
        (item.placement !== undefined && item.placement !== "inControlsMenu")
      ) {
        invalidDashboardField(`spec.prompts[${index}]`);
      }
      if (item.sources !== undefined) {
        if (!Array.isArray(item.sources)) {
          invalidDashboardField(`spec.prompts[${index}].sources`);
        }
        for (const [sourceIndex, source] of item.sources.entries()) {
          const sourceRecord = asRecord(source);
          if (!sourceRecord) {
            invalidDashboardField(`spec.prompts[${index}].sources[${sourceIndex}]`);
          }
          validateElementReference(
            sourceRecord.element,
            `spec.prompts[${index}].sources[${sourceIndex}].element`,
            [],
          );
        }
      }
    }
  }
  if (spec.preferences !== undefined) {
    const preferences = asRecord(spec.preferences);
    if (!preferences) {
      invalidDashboardField("spec.preferences");
    }
    if (preferences.layout !== undefined) {
      const layout = asRecord(preferences.layout);
      if (!layout || (layout.kind !== "GridLayout" && layout.kind !== "AutoGridLayout")) {
        invalidDashboardField("spec.preferences.layout");
      }
      validateLayout(preferences.layout, "spec.preferences.layout", []);
    }
  }

  const panelIds: DashboardDuplicateEntry[] = [];
  const elements = asRecord(spec.elements) ?? {};
  for (const name of Object.keys(elements).sort()) {
    const value = elements[name];
    const element = asRecord(value);
    const elementSpec = asRecord(element?.spec);
    if (!element || (element.kind !== "Panel" && element.kind !== "LibraryPanel") || !elementSpec) {
      invalidDashboardField(`spec.elements.${name}`);
    }
    if (element.kind === "Panel") {
      validatePanelSpec(elementSpec, `spec.elements.${name}.spec`);
    } else {
      validateLibraryPanelSpec(elementSpec, `spec.elements.${name}.spec`);
    }
    if (typeof elementSpec.id !== "number") {
      invalidDashboardField(`spec.elements.${name}.spec.id`);
    }
    panelIds.push({ value: elementSpec.id, field: `spec.elements.${name}.spec.id` });
  }
  const references: DashboardDuplicateEntry[] = [];
  validateLayout(spec.layout, "spec.layout", references);
  assertNoNewDashboardDuplicates(references, layoutReferenceEntries(previousSpec?.layout));
  assertNoNewDashboardDuplicates(panelIds, panelIdEntries(previousSpec?.elements));

  validateDashboardTimeSettings(asRecord(spec.timeSettings) ?? {});

  for (const [index, annotation] of ((spec.annotations ?? []) as unknown[]).entries()) {
    const query = asRecord(annotation);
    const querySpec = asRecord(query?.spec);
    if (
      !query ||
      query.kind !== "AnnotationQuery" ||
      !querySpec ||
      typeof querySpec.enable !== "boolean" ||
      typeof querySpec.hide !== "boolean" ||
      typeof querySpec.iconColor !== "string" ||
      typeof querySpec.name !== "string"
    ) {
      invalidDashboardField(`spec.annotations[${index}]`);
    }
    validateDataQuery(querySpec.query, `spec.annotations[${index}].spec.query`);
    if (querySpec.builtIn !== undefined && typeof querySpec.builtIn !== "boolean") {
      invalidDashboardField(`spec.annotations[${index}].spec.builtIn`);
    }
    if (querySpec.placement !== undefined && querySpec.placement !== "inControlsMenu") {
      invalidDashboardField(`spec.annotations[${index}].spec.placement`);
    }
  }
  for (const [index, variable] of ((spec.variables ?? []) as unknown[]).entries()) {
    const item = asRecord(variable);
    if (
      !item ||
      !["QueryVariable", "TextVariable", "ConstantVariable", "DatasourceVariable", "IntervalVariable", "CustomVariable", "GroupByVariable", "AdhocVariable", "SwitchVariable"].includes(item.kind as string) ||
      !asRecord(item.spec)
    ) {
      invalidDashboardField(`spec.variables[${index}]`);
    }
  }
  for (const [index, link] of ((spec.links ?? []) as unknown[]).entries()) {
    const item = asRecord(link);
    if (
      !item ||
      typeof item.title !== "string" ||
      (item.type !== "link" && item.type !== "dashboards") ||
      typeof item.icon !== "string" ||
      typeof item.tooltip !== "string" ||
      (item.tags !== undefined && (!Array.isArray(item.tags) || !item.tags.every((tag) => typeof tag === "string")))
    ) {
      invalidDashboardField(`spec.links[${index}]`);
    }
    for (const key of ["asDropdown", "targetBlank", "includeVars", "keepTime"]) {
      if (item[key] !== undefined && typeof item[key] !== "boolean") {
        invalidDashboardField(`spec.links[${index}].${key}`);
      }
    }
    if (item.url !== undefined && typeof item.url !== "string") {
      invalidDashboardField(`spec.links[${index}].url`);
    }
    if (item.placement !== undefined && item.placement !== "inControlsMenu") {
      invalidDashboardField(`spec.links[${index}].placement`);
    }
    if (item.origin !== undefined) {
      const origin = asRecord(item.origin);
      if (!origin || origin.type !== "datasource" || typeof origin.group !== "string") {
        invalidDashboardField(`spec.links[${index}].origin`);
      }
    }
  }
}
