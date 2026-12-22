import assert from "node:assert/strict";
import test from "node:test";

import { validateNotebookSpec } from "../src/resources/dashboard-kinds.js";

type TestNotebookSpec = Record<string, any>;

function notebookSpec(): TestNotebookSpec {
  const query = {
    kind: "DataQuery",
    group: "prometheus",
    version: "v0",
    labels: { environment: "production" },
    datasource: { name: "prometheus-main" },
    spec: { expr: "up" },
  };
  return {
    title: "Production notebook",
    tags: ["production"],
    timeSettings: { from: "now-1h", to: "now" },
    elements: {
      panel: {
        kind: "Panel",
        spec: {
          id: 1,
          title: "Availability",
          links: [{ title: "Details", url: "https://example.test", targetBlank: true }],
          data: {
            kind: "QueryGroup",
            spec: {
              queries: [{ kind: "PanelQuery", spec: { query, hidden: false } }],
              transformations: [{
                kind: "Transformation",
                group: "reduce",
                spec: {
                  options: { mode: "reduceFields" },
                  refId: "A",
                  disabled: false,
                  filter: { id: "byName", scope: "series", options: { name: "Availability" } },
                  topic: "series",
                },
              }],
              queryOptions: { timeFrom: "now-1h", maxDataPoints: 500, hideTimeOverride: false },
            },
          },
          vizConfig: {
            kind: "VizConfig",
            group: "timeseries",
            version: "v0",
            spec: {
              options: { legend: { showLegend: true } },
              fieldConfig: {
                defaults: {
                  unit: "percent",
                  decimals: 2,
                  min: 0,
                  max: 100,
                  mappings: [
                    { type: "value", options: { "100": { text: "Full", color: "green", icon: "check", index: 0 } } },
                    { type: "range", options: { from: 0, to: 100, result: { text: "Range" } } },
                    { type: "regex", options: { pattern: "^ok$", result: { color: "green" } } },
                    { type: "special", options: { match: "null", result: { text: "N/A" } } },
                  ],
                  thresholds: {
                    mode: "absolute",
                    steps: [{ value: 0, valueExpr: "$min", color: "red" }, { value: null, color: "gray" }],
                  },
                  color: { mode: "fixed", fixedColor: "blue", gradientColorTo: "green", seriesBy: "last", reverse: false, assignment: "seriesName" },
                  links: [{ title: "Details", url: "https://example.test", targetBlank: true }],
                  actions: [
                    {
                      type: "fetch",
                      title: "Fetch details",
                      fetch: {
                        method: "POST",
                        url: "https://example.test/query",
                        body: "{}",
                        queryParams: [["query", "up"]],
                        headers: [["Content-Type", "application/json"]],
                      },
                      confirmation: "Open details?",
                      oneClick: true,
                      variables: [{ key: "service", name: "Service", type: "string" }],
                      style: { backgroundColor: "blue" },
                    },
                    {
                      type: "infinity",
                      title: "Query details",
                      infinity: { method: "GET", url: "https://example.test/query", datasourceUid: "infinity-main" },
                    },
                  ],
                  noValue: "No data",
                  custom: { lineWidth: 2 },
                  fieldMinMax: true,
                  nullValueMode: "connected",
                  varMappings: { unit: "$unit" },
                },
                overrides: [{
                  __systemRef: "system",
                  matcher: { id: "byName", scope: "series", options: { name: "Availability" } },
                  properties: [{ id: "unit", value: "percent" }],
                }],
              },
            },
          },
          annotations: [{
            kind: "AnnotationQuery",
            spec: {
              query,
              enable: true,
              hide: false,
              iconColor: "blue",
              name: "Deployments",
              builtIn: false,
              filter: { ids: [1, 2], exclude: true },
              placement: "inControlsMenu",
              mappings: { time: { source: "field", value: "timestamp", regex: "(.*)" } },
              legacyOptions: { datasource: "prometheus" },
            },
          }],
        },
      },
    },
    layout: {
      kind: "NotebookLayout",
      spec: {
        cells: [{
          kind: "NotebookLayoutItem",
          spec: { element: { kind: "ElementReference", name: "panel" }, source: "user" },
        }],
      },
    },
  };
}

test("accepts nested Notebook panels with omitted or boolean transparency", () => {
  for (const transparent of [undefined, true, false]) {
    const spec = notebookSpec();
    if (transparent !== undefined) {
      spec.elements.panel.spec.transparent = transparent;
    }
    assert.doesNotThrow(() => validateNotebookSpec(spec), `transparent ${transparent}`);
  }
});

test("checks typed DataQuery references and Notebook panel options", () => {
  const invalidCases: Array<{ name: string; update: (spec: TestNotebookSpec) => void }> = [
    {
      name: "query labels",
      update: (spec) => { spec.elements.panel.spec.data.spec.queries[0].spec.query.labels = { environment: false }; },
    },
    {
      name: "panel transparency",
      update: (spec) => { spec.elements.panel.spec.transparent = "false"; },
    },
    {
      name: "query datasource",
      update: (spec) => { spec.elements.panel.spec.data.spec.queries[0].spec.query.datasource = { name: 3 }; },
    },
    {
      name: "transformation disabled",
      update: (spec) => { spec.elements.panel.spec.data.spec.transformations[0].spec.disabled = "false"; },
    },
    {
      name: "transformation topic",
      update: (spec) => { spec.elements.panel.spec.data.spec.transformations[0].spec.topic = "unknown"; },
    },
    {
      name: "transformation matcher scope",
      update: (spec) => { spec.elements.panel.spec.data.spec.transformations[0].spec.filter.scope = "unknown"; },
    },
    {
      name: "field override system reference",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.overrides[0].__systemRef = false; },
    },
    {
      name: "field override matcher scope",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.overrides[0].matcher.scope = "unknown"; },
    },
    {
      name: "field override property identifier",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.overrides[0].properties[0].id = 4; },
    },
    {
      name: "annotation built-in state",
      update: (spec) => { spec.elements.panel.spec.annotations[0].spec.builtIn = "false"; },
    },
    {
      name: "annotation placement",
      update: (spec) => { spec.elements.panel.spec.annotations[0].spec.placement = "header"; },
    },
    {
      name: "annotation filter identifiers",
      update: (spec) => { spec.elements.panel.spec.annotations[0].spec.filter.ids = ["panel"]; },
    },
    {
      name: "annotation mapping source",
      update: (spec) => { spec.elements.panel.spec.annotations[0].spec.mappings.time.source = "unknown"; },
    },
    {
      name: "annotation legacy options",
      update: (spec) => { spec.elements.panel.spec.annotations[0].spec.legacyOptions = []; },
    },
    {
      name: "field decimals",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.decimals = "2"; },
    },
    {
      name: "field value mapping kind",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.mappings[0].type = "unknown"; },
    },
    {
      name: "field threshold mode",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.thresholds.mode = "relative"; },
    },
    {
      name: "field color assignment",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.color.assignment = "unknown"; },
    },
    {
      name: "field action method",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.actions[0].fetch.method = "TRACE"; },
    },
    {
      name: "field action variable type",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.actions[0].variables[0].type = "number"; },
    },
    {
      name: "field null value mode",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.nullValueMode = "zero"; },
    },
    {
      name: "field variable mapping value",
      update: (spec) => { spec.elements.panel.spec.vizConfig.spec.fieldConfig.defaults.varMappings.unit = false; },
    },
  ];

  for (const invalidCase of invalidCases) {
    const spec = notebookSpec();
    invalidCase.update(spec);
    assert.throws(() => validateNotebookSpec(spec), undefined, invalidCase.name);
  }
});
