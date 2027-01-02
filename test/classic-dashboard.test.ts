import assert from "node:assert/strict";
import test from "node:test";
import { classicDashboardToV2Spec, v2DashboardToClassicSpec } from "../src/resources/classic-dashboard.js";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as JsonRecord;
}

function gridItem(name: string, y: number, height: number) {
  return {
    kind: "GridLayoutItem",
    spec: {
      x: 0,
      y,
      width: 12,
      height,
      element: { kind: "ElementReference", name },
    },
  };
}

function panelElement(id: number) {
  return {
    kind: "Panel",
    spec: {
      id,
      title: `Panel ${id}`,
      links: [],
      data: { kind: "QueryGroup", spec: { queries: [], transformations: [], queryOptions: {} } },
      vizConfig: {
        kind: "VizConfig",
        group: "timeseries",
        version: "v0",
        spec: { options: {}, fieldConfig: { defaults: {}, overrides: [] } },
      },
    },
  };
}

test("converts classic row panels into hidden, expanded, and collapsed rows", () => {
  const spec = classicDashboardToV2Spec({
    title: "Row conversion",
    panels: [
      { id: 1, type: "timeseries", title: "Before rows", pluginVersion: "12.0.0" },
      {
        id: 2,
        type: "row",
        title: "Expanded",
        collapsed: false,
        gridPos: { x: 0, y: 5, w: 24, h: 1 },
        panels: [{
          id: 3,
          type: "timeseries",
          title: "Library-backed",
          libraryPanel: { name: "Reusable panel", uid: "reusable-panel" },
          gridPos: { x: 0, y: 6, w: 12, h: 5 },
        }],
      },
      { id: 4, type: "table", title: "After row", gridPos: { x: 12, y: 7, w: 12, h: 5 } },
      {
        id: 5,
        type: "row",
        title: "Collapsed",
        collapsed: true,
        gridPos: { x: 0, y: 13, w: 24, h: 1 },
        panels: [{ id: 6, type: "timeseries", title: "Hidden panel", gridPos: { x: 0, y: 14, w: 24, h: 8 } }],
      },
    ],
  });

  const layout = asRecord(spec.layout);
  assert.equal(layout.kind, "RowsLayout");
  const rows = (asRecord(layout.spec).rows as unknown[]).map(asRecord);
  assert.equal(rows.length, 3);

  const hiddenRowSpec = asRecord(rows[0].spec);
  assert.equal(hiddenRowSpec.hideHeader, true);
  const hiddenItems = asRecord(asRecord(hiddenRowSpec.layout).spec).items as unknown[];
  assert.equal(asRecord(asRecord(hiddenItems[0]).spec).y, 0);
  assert.equal(asRecord(asRecord(hiddenItems[0]).spec).width, 6);
  assert.equal(asRecord(asRecord(hiddenItems[0]).spec).height, 3);
  const panelOne = asRecord(asRecord(spec.elements)["panel-1"]);
  assert.equal(panelOne.kind, "Panel");
  const panelOneVizConfig = asRecord(asRecord(asRecord(panelOne.spec).vizConfig).spec);
  assert.equal(panelOneVizConfig.pluginVersion, "12.0.0");

  const expandedSpec = asRecord(rows[1].spec);
  assert.equal(expandedSpec.title, "Expanded");
  assert.equal(expandedSpec.collapse, false);
  const expandedItems = asRecord(asRecord(expandedSpec.layout).spec).items as unknown[];
  assert.deepEqual(expandedItems.map((item) => asRecord(asRecord(item).spec).y), [0, 1]);
  assert.equal(asRecord(asRecord(spec.elements)["panel-3"]).kind, "LibraryPanel");

  const collapsedSpec = asRecord(rows[2].spec);
  assert.equal(collapsedSpec.collapse, true);
  const collapsedItems = asRecord(asRecord(collapsedSpec.layout).spec).items as unknown[];
  assert.equal(asRecord(asRecord(collapsedItems[0]).spec).y, 0);
});

test("converts v2 expanded rows to top-level panels and collapsed rows to nested panels", () => {
  const classic = v2DashboardToClassicSpec({
    title: "Rows from v2",
    elements: { "panel-1": panelElement(1), "panel-2": panelElement(2), "panel-3": panelElement(3) },
    layout: {
      kind: "RowsLayout",
      spec: {
        rows: [
          {
            kind: "RowsLayoutRow",
            spec: { hideHeader: true, layout: { kind: "GridLayout", spec: { items: [gridItem("panel-1", 0, 4)] } } },
          },
          {
            kind: "RowsLayoutRow",
            spec: { title: "Expanded", collapse: false, layout: { kind: "GridLayout", spec: { items: [gridItem("panel-2", 0, 6)] } } },
          },
          {
            kind: "RowsLayoutRow",
            spec: { title: "Collapsed", collapse: true, layout: { kind: "GridLayout", spec: { items: [gridItem("panel-3", 0, 7)] } } },
          },
        ],
      },
    },
  });

  const panels = classic.panels as JsonRecord[];
  assert.deepEqual(panels.map((panel) => panel.type), ["timeseries", "row", "timeseries", "row"]);
  assert.equal(asRecord(panels[0].gridPos).y, 0);
  assert.equal(panels[1].title, "Expanded");
  assert.equal(panels[1].id, 4);
  assert.equal("panels" in panels[1], false);
  assert.equal(asRecord(panels[2].gridPos).y, 5);
  assert.equal(panels[3].title, "Collapsed");
  assert.equal(panels[3].id, 5);
  const collapsedPanels = panels[3].panels as JsonRecord[];
  assert.equal(collapsedPanels.length, 1);
  assert.equal(asRecord(collapsedPanels[0].gridPos).y, 12);
});

test("converts tabs to expanded rows and uses Grafana auto-grid heights", () => {
  const classic = v2DashboardToClassicSpec({
    title: "Tabs and auto grid",
    elements: { "panel-1": panelElement(1), "panel-2": panelElement(2), "panel-3": panelElement(3) },
    layout: {
      kind: "TabsLayout",
      spec: {
        tabs: [
          { kind: "TabsLayoutTab", spec: { title: "First tab", layout: { kind: "AutoGridLayout", spec: { maxColumnCount: 2, rowHeightMode: "standard", items: [{ spec: { element: { name: "panel-1" } } }, { spec: { element: { name: "panel-2" } } }] } } } },
          { kind: "TabsLayoutTab", spec: { title: "Second tab", layout: { kind: "GridLayout", spec: { items: [gridItem("panel-3", 0, 3)] } } } },
        ],
      },
    },
  });

  const panels = classic.panels as JsonRecord[];
  assert.deepEqual(panels.map((panel) => panel.type), ["row", "timeseries", "timeseries", "row", "timeseries"]);
  assert.equal(asRecord(panels[1].gridPos).h, 9);
  assert.equal(asRecord(panels[1].gridPos).x, 0);
  assert.equal(asRecord(panels[2].gridPos).x, 12);
  assert.equal(asRecord(panels[3].gridPos).y, 10);
  assert.equal(asRecord(panels[4].gridPos).y, 11);
});

test("preserves plugin versions and emits Grafana library-panel references", () => {
  const classic = v2DashboardToClassicSpec({
    title: "Plugin metadata",
    elements: {
      "panel-1": {
        ...panelElement(1),
        spec: {
          ...asRecord(panelElement(1).spec),
          vizConfig: {
            kind: "VizConfig",
            group: "timeseries",
            version: "v0",
            spec: { options: {}, fieldConfig: { defaults: {}, overrides: [] }, pluginVersion: "12.0.0" },
          },
        },
      },
      "panel-2": {
        kind: "LibraryPanel",
        spec: { id: 2, title: "Shared", libraryPanel: { uid: "shared", name: "Shared panel" } },
      },
    },
    layout: {
      kind: "GridLayout",
      spec: { items: [gridItem("panel-1", 0, 3), gridItem("panel-2", 3, 3)] },
    },
  });

  const panels = classic.panels as JsonRecord[];
  assert.equal(panels[0].pluginVersion, "12.0.0");
  assert.equal(panels[1].type, "library-panel-ref");
  assert.deepEqual(panels[1].libraryPanel, { name: "Shared panel", uid: "shared" });
});

test("migrates classic Angular panels and removes BOMs from viz data", () => {
  const spec = classicDashboardToV2Spec({
    title: "Angular migration",
    panels: [
      {
        id: 1,
        type: "singlestat",
        title: "Legacy stat",
        valueName: "current",
        options: { note: "\uFEFFkept" },
        fieldConfig: { defaults: { links: [{ url: "\uFEFFhttps://example.test" }] }, overrides: [] },
      },
      {
        id: 2,
        type: "graph",
        title: "Legacy graph",
        xaxis: { mode: "series" },
        legend: { values: true },
      },
    ],
  });

  const elements = asRecord(spec.elements);
  const first = asRecord(elements["panel-1"]);
  const firstVizConfig = asRecord(asRecord(asRecord(first.spec).vizConfig));
  const firstVizSpec = asRecord(firstVizConfig.spec);
  assert.equal(firstVizConfig.group, "stat");
  const firstOptions = asRecord(firstVizSpec.options);
  assert.equal(firstOptions.note, "kept");
  assert.deepEqual(firstOptions.__angularMigration, {
    autoMigrateFrom: "singlestat",
    originalOptions: { valueName: "current" },
  });
  const fieldConfig = asRecord(firstVizSpec.fieldConfig);
  const fieldDefaults = asRecord(fieldConfig.defaults);
  assert.equal(asRecord((fieldDefaults.links as unknown[])[0]).url, "https://example.test");

  const secondVizConfig = asRecord(asRecord(asRecord(elements["panel-2"]).spec).vizConfig);
  assert.equal(secondVizConfig.group, "bargauge");
});

test("maps classic field configuration into v2 field defaults and overrides", () => {
  const classic = {
    title: "Field config",
    panels: [{
      id: 1,
      type: "table",
      fieldConfig: {
        defaults: {
          unit: "ms",
          decimals: 2,
          color: { mode: "fixed", fixedColor: "green", reverse: true },
          mappings: [
            { type: "value", options: { "0": { text: "idle", color: "gray", index: 0 } } },
            { type: "range", options: { from: 1, to: 10, result: { text: "normal" } } },
            { type: "regex", options: { pattern: "^ok$", result: { text: "healthy" } } },
            { type: "special", options: { match: "null", result: { text: "unknown" } } },
          ],
          thresholds: { mode: "absolute", steps: [{ value: null, color: "green" }, { value: 10, color: "red" }] },
          varMappings: { source: "$source", ignored: 3 },
          actions: [{
            type: "fetch",
            title: "Open status",
            fetch: { method: "GET", url: "https://example.test", queryParams: [["source", "api"]], headers: [] },
          }],
        },
        overrides: [{
          __systemRef: "system",
          matcher: { id: "byName", scope: "nested", options: { name: "Latency" } },
          properties: [{ id: "links", value: [{ url: "\uFEFFhttps://example.test/details" }] }],
        }],
      },
    }],
  };
  const v2 = classicDashboardToV2Spec(classic);
  const element = asRecord(asRecord(v2.elements)["panel-1"]);
  const vizConfig = asRecord(asRecord(asRecord(element.spec).vizConfig).spec);
  const fieldConfig = asRecord(vizConfig.fieldConfig);
  const defaults = asRecord(fieldConfig.defaults);
  assert.deepEqual(defaults.mappings, [
    { type: "value", options: { "0": { text: "idle", color: "gray", index: 0 } } },
    { type: "range", options: { from: 1, to: 10, result: { text: "normal" } } },
    { type: "regex", options: { pattern: "^ok$", result: { text: "healthy" } } },
    { type: "special", options: { match: "null", result: { text: "unknown" } } },
  ]);
  assert.deepEqual(defaults.varMappings, { source: "$source" });
  assert.deepEqual(defaults.actions, [{
    type: "fetch",
    title: "Open status",
    fetch: { method: "GET", url: "https://example.test", queryParams: [["source", "api"]], headers: [] },
  }]);
  const overrides = fieldConfig.overrides as JsonRecord[];
  assert.equal(asRecord(overrides[0].matcher).scope, "nested");
  assert.deepEqual((overrides[0].properties as JsonRecord[])[0].value, [{ url: "https://example.test/details" }]);

  const roundTrip = v2DashboardToClassicSpec({ title: "Field config", elements: v2.elements, layout: v2.layout });
  const roundTrippedPanel = (roundTrip.panels as JsonRecord[])[0];
  assert.deepEqual(roundTrippedPanel.fieldConfig, fieldConfig);
});

test("emits classic dashboard settings and schema defaults from v2", () => {
  const classic = v2DashboardToClassicSpec({
    title: "Settings",
    editable: false,
    liveNow: true,
    revision: 9,
    preload: true,
    tags: ["systems"],
    cursorSync: "Tooltip",
    timeSettings: {
      from: "now-24h",
      to: "now",
      timezone: "utc",
      autoRefresh: "30s",
      autoRefreshIntervals: ["30s", "1m"],
      hideTimepicker: true,
      fiscalYearStartMonth: 3,
      weekStart: "monday",
      nowDelay: "1m",
      quickRanges: [{ display: "Last 7 days", from: "now-7d", to: "now" }],
    },
  });

  assert.equal(classic.schemaVersion, 42);
  assert.equal(classic.editable, false);
  assert.equal(classic.liveNow, true);
  assert.equal(classic.revision, 9);
  assert.equal(classic.preload, true);
  assert.equal(classic.graphTooltip, 2);
  assert.equal(classic.fiscalYearStartMonth, 3);
  assert.equal(classic.weekStart, "monday");
  assert.equal(asRecord(classic.timepicker).hidden, true);
  assert.deepEqual(asRecord(classic.timepicker).refresh_intervals, ["30s", "1m"]);
  assert.deepEqual(asRecord(classic.timepicker).quick_ranges, [{ display: "Last 7 days", from: "now-7d", to: "now" }]);

  const defaults = classicDashboardToV2Spec({ title: "Defaults", revision: 12 });
  assert.equal(defaults.editable, true);
  assert.equal(defaults.liveNow, false);
  assert.equal(defaults.revision, 12);
  assert.equal(asRecord(defaults.timeSettings).timezone, "browser");
  const userTimezone = classicDashboardToV2Spec({ title: "Use profile timezone", timezone: "" });
  assert.equal(Object.hasOwn(asRecord(userTimezone.timeSettings), "timezone"), false);
});

test("preserves query variable sorting and static options across conversion", () => {
  const v2 = classicDashboardToV2Spec({
    title: "Variable settings",
    templating: {
      list: [{
        type: "query",
        name: "service",
        query: { query: "label_values(service)" },
        sort: 3,
        regexApplyTo: "text",
        staticOptions: [{ text: "All services", value: "*", selected: false }],
        staticOptionsOrder: "after",
        allowCustomValue: false,
      }],
    },
  });
  const variable = asRecord((v2.variables as unknown[])[0]);
  const variableSpec = asRecord(variable.spec);
  assert.equal(variableSpec.sort, "numericalAsc");
  assert.equal(variableSpec.regexApplyTo, "text");
  assert.equal(variableSpec.staticOptionsOrder, "after");

  const classic = v2DashboardToClassicSpec({
    title: "Variable settings",
    variables: v2.variables,
    elements: {},
    layout: { kind: "GridLayout", spec: { items: [] } },
  });
  const queryVariable = asRecord((asRecord(classic.templating).list as unknown[])[0]);
  assert.equal(queryVariable.sort, 3);
  assert.equal(queryVariable.regexApplyTo, "text");
  assert.equal(queryVariable.staticOptionsOrder, "after");
  assert.deepEqual(queryVariable.staticOptions, [{ text: "All services", value: "*", selected: false }]);
  assert.equal(queryVariable.allowCustomValue, false);
});

test("preserves annotation filters, mappings, built-in state, and extra fields", () => {
  const v2 = classicDashboardToV2Spec({
    title: "Annotation compatibility",
    annotations: {
      list: [{
        name: "Deployments",
        type: "dashboard",
        builtIn: 1,
        enable: true,
        hide: false,
        iconColor: "#00a3ff",
        datasource: { type: "prometheus", uid: "prom" },
        target: { refId: "A", expr: "deployments_total" },
        filter: { exclude: true, ids: [2, 4] },
        mappings: {
          time: "timestamp",
          text: { source: "text", value: "description", regex: "^(.*)$" },
          tags: { source: "skip" },
        },
        customSource: "preserved",
      }],
    },
  });
  const annotation = asRecord((v2.annotations as unknown[])[0]);
  const annotationSpec = asRecord(annotation.spec);
  assert.equal(annotationSpec.builtIn, true);
  assert.deepEqual(annotationSpec.filter, { exclude: true, ids: [2, 4] });
  assert.deepEqual(annotationSpec.mappings, {
    time: { source: "field", value: "timestamp" },
    text: { source: "text", value: "description", regex: "^(.*)$" },
    tags: { source: "skip" },
  });
  assert.deepEqual(annotationSpec.legacyOptions, { type: "dashboard", customSource: "preserved" });

  const classic = v2DashboardToClassicSpec({ title: "Annotation compatibility", annotations: v2.annotations, elements: {}, layout: { kind: "GridLayout", spec: { items: [] } } });
  const restoredAnnotation = asRecord((asRecord(classic.annotations).list as unknown[])[0]);
  assert.equal(restoredAnnotation.builtIn, 1);
  assert.equal(restoredAnnotation.type, "dashboard");
  assert.deepEqual(restoredAnnotation.target, { refId: "A", expr: "deployments_total" });
  assert.deepEqual(restoredAnnotation.filter, { exclude: true, ids: [2, 4] });
  assert.deepEqual(restoredAnnotation.mappings, {
    time: { source: "field", value: "timestamp" },
    text: { source: "text", value: "description", regex: "^(.*)$" },
    tags: { source: "skip" },
  });
  assert.equal(restoredAnnotation.customSource, "preserved");
});

test("preserves dashboard link placement and transformation topics", () => {
  const v2 = classicDashboardToV2Spec({
    title: "Link and transformation metadata",
    links: [{ title: "Runbook", type: "link", url: "\uFEFFhttps://example.test/runbook", placement: "inControlsMenu" }],
    panels: [{
      id: 1,
      type: "table",
      transformations: [{ id: "labelsToFields", topic: "annotations", options: { mode: "columns" } }],
    }],
  });
  assert.equal((v2.links as JsonRecord[])[0].url, "https://example.test/runbook");
  assert.equal((v2.links as JsonRecord[])[0].placement, "inControlsMenu");

  const element = asRecord(asRecord(v2.elements)["panel-1"]);
  const transformation = asRecord((asRecord(asRecord(asRecord(element.spec).data).spec).transformations as unknown[])[0]);
  assert.equal(asRecord(transformation.spec).topic, "annotations");

  const classic = v2DashboardToClassicSpec({ title: "Link and transformation metadata", elements: v2.elements, links: v2.links, layout: v2.layout });
  assert.equal((classic.links as JsonRecord[])[0].placement, "inControlsMenu");
  assert.equal(asRecord(((classic.panels as JsonRecord[])[0].transformations as unknown[])[0]).topic, "annotations");
});

test("matches Grafana datasource fallback, mixed-panel, and query-ref behavior", () => {
  const spec = classicDashboardToV2Spec({
    title: "Datasource behavior",
    templating: { list: [{ type: "datasource", name: "source" }] },
    panels: [
      {
        id: 1,
        type: "timeseries",
        datasource: { uid: "prom-main" },
        targets: [
          { refId: "B", expr: "up" },
          { datasource: {}, expr: "up == 1" },
          { refId: "A", datasource: { uid: "loki-default", type: "loki" }, expr: "up == 2" },
          { expr: "up == 3" },
          { refId: "E", datasource: { uid: "__expr__", type: "__expr__" }, expression: "A", type: "math" },
        ],
      },
      {
        id: 2,
        type: "timeseries",
        datasource: { uid: "-- Mixed --", type: "mixed" },
        targets: [
          { refId: "A", expr: "up" },
          { refId: "B", datasource: { uid: "prom-main" }, expr: "up == 1" },
        ],
      },
      {
        id: 3,
        type: "timeseries",
        datasource: { type: "datasource" },
        targets: [{ refId: "A", expr: "up" }],
      },
      {
        id: 4,
        type: "timeseries",
        targets: [
          { refId: "A", datasource: "default", expr: "up" },
          { refId: "B", datasource: "missing-source", expr: "up == 1" },
        ],
      },
    ],
  }, [
    { uid: "loki-default", name: "Loki", type: "loki", isDefault: true },
    { uid: "prom-main", name: "Prometheus", type: "prometheus", isDefault: false },
  ]);

  const elements = asRecord(spec.elements);
  const datasourceVariable = asRecord((spec.variables as unknown[])[0]);
  assert.equal(asRecord(datasourceVariable.spec).pluginId, "loki");
  const panelOne = asRecord(asRecord(elements["panel-1"]).spec);
  const panelOneQueries = asRecord(asRecord(panelOne.data).spec).queries as unknown[];
  const queryRecords = panelOneQueries.map((query) => asRecord(query));
  assert.deepEqual(queryRecords.map((query) => asRecord(query.spec).refId), ["B", "C", "A", "D", "E"]);
  assert.equal(asRecord(asRecord(queryRecords[0].spec).query).group, "prometheus");
  assert.equal(asRecord(asRecord(queryRecords[1].spec).query).group, "prometheus");
  assert.equal(asRecord(asRecord(queryRecords[2].spec).query).group, "prometheus");
  assert.deepEqual(asRecord(asRecord(queryRecords[2].spec).query).datasource, { name: "prom-main" });
  assert.equal(asRecord(asRecord(queryRecords[4].spec).query).group, "__expr__");

  const panelTwo = asRecord(asRecord(elements["panel-2"]).spec);
  const panelTwoQueries = asRecord(asRecord(panelTwo.data).spec).queries as unknown[];
  const mixedQuery = asRecord(asRecord(panelTwoQueries[0]).spec).query;
  assert.equal(asRecord(mixedQuery).group, "");
  assert.equal(asRecord(mixedQuery).datasource, undefined);
  assert.equal(asRecord(asRecord(asRecord(panelTwoQueries[1]).spec).query).group, "prometheus");

  const panelThree = asRecord(asRecord(elements["panel-3"]).spec);
  const panelThreeQueries = asRecord(asRecord(panelThree.data).spec).queries as unknown[];
  const builtInQuery = asRecord(asRecord(panelThreeQueries[0]).spec).query;
  assert.equal(asRecord(builtInQuery).group, "datasource");
  assert.deepEqual(asRecord(builtInQuery).datasource, { name: "grafana" });

  const panelFour = asRecord(asRecord(elements["panel-4"]).spec);
  const panelFourQueries = asRecord(asRecord(panelFour.data).spec).queries as unknown[];
  const defaultStringQuery = asRecord(asRecord(panelFourQueries[0]).spec).query;
  assert.equal(asRecord(defaultStringQuery).group, "loki");
  assert.deepEqual(asRecord(defaultStringQuery).datasource, { name: "loki-default" });
  const unknownStringQuery = asRecord(asRecord(panelFourQueries[1]).spec).query;
  assert.equal(asRecord(unknownStringQuery).group, "");
  assert.deepEqual(asRecord(unknownStringQuery).datasource, { name: "missing-source" });
});

test("places the panels of dashboards from before the grid layout", () => {
  const panel = (id: number, extra: JsonRecord = {}) => ({ id, type: "timeseries", title: `Panel ${id}`, ...extra });
  const positions = (items: unknown) => (items as JsonRecord[]).map((item) => {
    const { x, y, width, height, element } = asRecord(item.spec);
    return [asRecord(element).name, x, y, width, height];
  });

  const plain = classicDashboardToV2Spec({
    title: "Rows without titles",
    schemaVersion: 14,
    rows: [
      { height: "250px", panels: [panel(1, { span: 8 }), panel(2, { span: 4, height: 100 }), panel(3, { span: 4, height: 100 })] },
      { height: 200, panels: [panel(4, { span: 12 }), panel(5)] },
    ],
  });
  assert.equal(asRecord(plain.layout).kind, "GridLayout");
  assert.deepEqual(Object.keys(asRecord(plain.elements)).length, 5);
  assert.deepEqual(positions(asRecord(asRecord(plain.layout).spec).items), [
    ["panel-1", 0, 0, 16, 7],
    ["panel-2", 16, 0, 8, 3],
    ["panel-3", 16, 3, 8, 3],
    ["panel-4", 0, 7, 24, 6],
    ["panel-5", 0, 13, 8, 6],
  ]);

  const titled = classicDashboardToV2Spec({
    title: "Rows with titles",
    schemaVersion: 14,
    rows: [
      { title: "Open", showTitle: true, panels: [panel(1, { span: 6 })] },
      { title: "Closed", collapse: true, panels: [panel(2, { span: 6 })] },
    ],
  });
  const rows = (asRecord(asRecord(titled.layout).spec).rows as JsonRecord[]).map((row) => asRecord(row.spec));
  assert.deepEqual(rows.map((row) => [row.title, row.collapse]), [["Open", false], ["Closed", true]]);
  assert.deepEqual(Object.keys(asRecord(titled.elements)).sort(), ["panel-1", "panel-2"]);

  const current = classicDashboardToV2Spec({ title: "Current", schemaVersion: 42, panels: [], rows: [{ panels: [panel(1)] }] });
  assert.deepEqual(current.elements, {}, "`rows` has no meaning in later schema versions");
});

test("keeps the datasource of ad hoc filters across conversion", () => {
  const datasource = { type: "prometheus", uid: "prom-main" };
  const spec = classicDashboardToV2Spec({
    title: "Ad hoc filters",
    schemaVersion: 42,
    panels: [],
    templating: { list: [{ type: "adhoc", name: "Filters", datasource, filters: [] }] },
  });
  const variable = asRecord((spec.variables as unknown[])[0]);
  assert.deepEqual(variable.datasource, { name: "prom-main" });
  const classic = v2DashboardToClassicSpec(spec as unknown as Parameters<typeof v2DashboardToClassicSpec>[0]);
  const [restored] = asRecord(classic.templating).list as JsonRecord[];
  assert.deepEqual(asRecord(restored).datasource, datasource);
});

test("panel IDs wrap safely and skip occupied IDs", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const result = classicDashboardToV2Spec({ title: "IDs", panels: [{ id: 1 }, { id: max }, {}, {}] });
  assert.deepEqual(Object.keys(asRecord(result.elements)), ["panel-1", `panel-${max}`, "panel-2", "panel-3"]);
});

test("generated query IDs skip later explicit IDs across the alphabet boundary", () => {
  const targets = [...Array.from({ length: 27 }, () => ({})), { refId: "AA" }];
  const result = classicDashboardToV2Spec({ title: "Queries", panels: [{ targets }] });
  const panel = asRecord(asRecord(result.elements)["panel-1"]);
  const data = asRecord(asRecord(panel.spec).data);
  const queries = asRecord(data.spec).queries;
  assert.ok(Array.isArray(queries));
  assert.deepEqual(queries.slice(-3).map((query) => query.spec.refId), ["Z", "AB", "AA"]);
});
