import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import test, { type TestContext } from "node:test";
import { createDefaultDataSourceQueryRegistry, createPrometheusQueryExecutor } from "../src/plugins-api.js";
import { loadConfig } from "../src/config.js";
import { startGrafanaServer } from "../src/server.js";

async function upstream(t: TestContext, listener: RequestListener) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

const traceUrl = "https://traces.example/trace/${__value.raw}";
const datasource = { uid: "metrics", type: "prometheus" };
async function grafana(t: TestContext, url: string, options = {}) {
  const executor = createPrometheusQueryExecutor({
    sources: [{ organizationId: 1, uid: datasource.uid, url, traceUrl }], ...options,
  });
  const config = loadConfig({ GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:" });
  config.server = { host: "127.0.0.1", port: 0 };
  const app = await startGrafanaServer(config, {
    dataSourceQueryRegistry: createDefaultDataSourceQueryRegistry().register("prometheus", executor),
  });
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const post = (path: string, body: unknown, signal?: AbortSignal) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: "POST", headers: { connection: "close", "content-type": "application/json", authorization: "Basic " + Buffer.from("admin:admin").toString("base64") },
    body: JSON.stringify(body), signal: signal ?? null,
  });
  const create = await post("/api/datasources", { ...datasource, name: "Metrics", url, access: "proxy" });
  assert.equal(create.status, 200, await create.text());
  return post;
}

test("Grafana panels query a prefixed Prometheus endpoint and retain trace links and sparse labels", async (t) => {
  const metric = { __name__: "orders_total", service: "shop" };
  const calls = new Map<string, URL>();
  const url = await upstream(t, (req, res) => {
    const request = new URL(req.url!, "http://localhost");
    calls.set(request.pathname, request);
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, undefined);
    const data = request.pathname.endsWith("query_range")
      ? { resultType: "matrix", result: [{ metric, values: [[1.125, "1.25"], [2.125, "NaN"], [3.125, "+Inf"]] }] }
      : [{ seriesLabels: metric, exemplars: [
        { labels: { trace_id: "0001", span_id: "00ff" }, timestamp: 1.225, value: "2" },
        { labels: { trace_id: "0002", request: "abc" }, timestamp: 2.6, value: "3.5" },
      ] }];
    res.end(JSON.stringify({ status: "success", data }));
  });
  const post = await grafana(t, url + "/v1/prometheus/");
  const expr = 'orders_total{service="a+b & c"}';
  const response = await post("/api/ds/query", {
    from: "1125", to: "3125", queries: [{ refId: "Q", datasource, expr, intervalMs: 100, maxDataPoints: 3, exemplar: true }],
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  const [series, exemplar] = result.results.Q.frames;
  assert.deepEqual(series.data.values, [[1125, 2125, 3125], [1.25, null, null]]);
  assert.equal(series.schema.refId, "Q");
  assert.deepEqual(series.schema.fields[1].labels, metric);
  assert.equal(series.schema.fields[0].config.interval, 1_000);
  assert.equal(exemplar.schema.meta.dataTopic, "annotations");
  assert.equal(exemplar.schema.meta.custom.resultType, "exemplar");
  assert.equal(exemplar.schema.fields[2].name, "trace_id");
  assert.equal(exemplar.schema.fields[2].config.links[0].url, traceUrl);
  assert.deepEqual(exemplar.data.values, [[1225, 2600], [2, 3.5], ["0001", "0002"], ["00ff", null], [null, "abc"]]);
  const range = { query: expr, start: "1.125", end: "3.125" };
  assert.deepEqual(Object.fromEntries(calls.get("/v1/prometheus/api/v1/query_range")!.searchParams), { ...range, step: "1000ms" });
  assert.deepEqual(Object.fromEntries(calls.get("/v1/prometheus/api/v1/query_exemplars")!.searchParams), range);
});

test("instant vectors and scalars preserve separate query references and use the panel end", async (t) => {
  const url = await upstream(t, (req, res) => {
    const request = new URL(req.url!, "http://localhost");
    assert.equal(request.pathname, "/api/v1/query");
    assert.equal(request.searchParams.get("time"), "5.25");
    const data = request.searchParams.get("query") === "up"
      ? { resultType: "vector", result: [{ metric: { job: "api" }, value: [5.25, "1"] }, { metric: { job: "db" }, value: [5.25, "0"] }] }
      : { resultType: "scalar", result: [5.25, "2e1"] };
    res.end(JSON.stringify({ status: "success", data }));
  });
  const post = await grafana(t, url);
  const queries = ["up", "scalar(up)"].map((expr, i) => ({ refId: "R" + i, expr, datasource, instant: true }));
  const { results } = await (await post("/api/ds/query", { from: 0, to: 5250, queries })).json();
  assert.deepEqual(results.R0.frames.map((f: { data: { values: unknown[][] } }) => f.data.values), [[[5250], [1]], [[5250], [0]]]);
  assert.deepEqual(results.R1.frames[0].data.values, [[5250], [20]]);
});

test("bindings are opt-in and pin the stored source, HTTP method and redirect policy", async (t) => {
  assert.equal(createDefaultDataSourceQueryRegistry().get("prometheus"), undefined);
  let calls = 0;
  const url = await upstream(t, (req, res) => {
    calls++;
    res.writeHead(302, { Location: "/unexpected" }).end();
  });
  const post = await grafana(t, url);
  await post("/api/datasources", { ...datasource, name: "Other", uid: "other", url });
  for (const [model, status] of [
    [{ datasource: { ...datasource, uid: "other" }, expr: "up" }, 403],
    [{ expr: "up", instant: "true" }, 400],
    [{ expr: " " }, 400],
    [{ expr: "up", range: false }, 400],
    [{ expr: "up", url: url + "/other" }, 502],
  ] as const) {
    const response = await post("/api/ds/query", { from: 0, to: 1, queries: [{ datasource, ...model }] });
    assert.equal((await response.json()).results.A.status, status);
  }
  assert.equal(calls, 1);
  const source = { organizationId: 1, uid: "metrics", url };
  assert.throws(() => createPrometheusQueryExecutor({ sources: [source, source] }), /Duplicate/);
  assert.throws(() => createPrometheusQueryExecutor({ sources: [{ ...source, url: "file:///test" }] }), /HTTP/);
  assert.throws(() => createPrometheusQueryExecutor({ sources: [{ ...source, traceUrl: "https://example.com" }] }), /trace URL/);
});

test("limits and malformed responses surface per-query errors and leave successful siblings intact", async (t) => {
  const url = await upstream(t, (req, res) => {
    const query = new URL(req.url!, "http://localhost").searchParams.get("query");
    if (query === "large") res.end("x".repeat(1025));
    else if (query === "invalid") res.end("oops");
    else if (query === "bad") res.writeHead(422).end("private upstream message");
    else if (query === "hist") res.end(JSON.stringify({ status: "success", data: { resultType: "matrix", result: [{ metric: {}, histograms: [] }] } }));
    else res.end(JSON.stringify({ status: "success", data: { resultType: "matrix", result: [] } }));
  });
  const post = await grafana(t, url, { maxResponseBytes: 1024 });
  const queries = ["ok", "large", "invalid", "bad", "hist"].map((expr) => ({ refId: expr, expr, datasource }));
  const { results } = await (await post("/api/ds/query", { from: 0, to: 100, queries })).json();
  assert.deepEqual(results.ok, { frames: [] });
  assert.match(results.large.error, /maxResponseBytes/);
  assert.equal(results.invalid.status, 502);
  assert.equal(results.bad.status, 422);
  assert.doesNotMatch(results.bad.error, /private/);
  assert.match(results.hist.error, /histogram/);
});

test("a client disconnect cancels a pending Prometheus response", { timeout: 8_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const url = await upstream(t, (_req, res) => {
    res.once("close", () => closed.resolve());
    res.writeHead(200).write("{");
    started.resolve();
  });
  const post = await grafana(t, url);
  const controller = new AbortController();
  const pending = post("/api/ds/query", { from: 0, to: 100, queries: [{ datasource, expr: "up" }] }, controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await closed.promise;
});

test("an instant queryType evaluates at the panel end between steps and honors explicit views", async (t) => {
  const url = await upstream(t, (req, res) => {
    const { pathname, searchParams } = new URL(req.url!, "http://localhost");
    if (pathname.endsWith("/query")) {
      assert.equal(searchParams.get("time"), "2.001");
      res.end(JSON.stringify({ status: "success", data: {
        resultType: "vector", result: [{ metric: { revision: "candidate" }, value: [2.001, "1"] }],
      } }));
    } else if (pathname.endsWith("/query_range")) {
      res.end(JSON.stringify({ status: "success", data: {
        resultType: "matrix", result: [{ metric: { revision: "candidate" }, values: [[2, "0"]] }],
      } }));
    } else {
      assert.equal(pathname, "/api/v1/query_exemplars");
      res.end(JSON.stringify({ status: "success", data: [] }));
    }
  });
  const post = await grafana(t, url);
  const query = { expr: "fare_reject", datasource, queryType: "instant", intervalMs: 1_000 };
  const { results } = await (await post("/api/ds/query", { from: 0, to: 2001, queries: [
    { ...query, refId: "end", exemplar: true },
    { ...query, refId: "range", instant: false, range: true },
    { ...query, refId: "both", instant: true, range: true },
    { ...query, refId: "endOnly", range: false },
  ] })).json();
  assert.deepEqual(results.end.frames[0].data.values, [[2001], [1]]);
  assert.deepEqual(results.range.frames[0].data.values, [[2000], [0]]);
  assert.equal(results.range.frames.length, 1);
  assert.equal(results.both.frames.length, 2);
  assert.deepEqual(results.endOnly.frames[0].data.values, [[2001], [1]]);
});

test("native histograms keep sparse heatmap cells, mixed floats and trace annotations", async (t) => {
  const metric = { __name__: "order_duration_seconds", job: "store", route: "/order" };
  const sample = [2.125, { count: "7", sum: "1.5", buckets: [
    [1, "-Inf", "-1", "2"], [2, "-1", "0", "1"], [3, "0", "0", "1"], [0, "0", "+Inf", "3"],
  ] }];
  const url = await upstream(t, (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    const data = {
      "/api/v1/query_range": { resultType: "matrix", result: [{
        metric, values: [[1, "5"]], histograms: [
          sample,
          [3.125, { count: "0", sum: "0" }],
          [4.125, { count: "0.5", sum: "2.5", buckets: [[0, "4", "6", "0.5"]] }],
        ],
      }] },
      "/api/v1/query": { resultType: "vector", result: [{ metric, histogram: sample }] },
      "/api/v1/query_exemplars": [{
        seriesLabels: metric, exemplars: [{ labels: { trace_id: "abcd" }, timestamp: 2.1, value: "0" }],
      }],
    }[path];
    res.end(JSON.stringify({ status: "success", data }));
  });
  const post = await grafana(t, url);
  const response = await post("/api/ds/query", {
    from: 1000, to: 4125, queries: [{
      datasource, refId: "H", expr: metric.__name__, range: true, instant: true, exemplar: true, intervalMs: 1000,
    }],
  });
  const { results } = await response.json();
  assert.equal(results.H.error, undefined);
  assert.equal(results.H.frames.length, 4);
  const [range, floats, instant, exemplars] = results.H.frames;
  for (const frame of [range, instant]) {
    assert.equal(frame.schema.refId, "H");
    assert.equal(frame.schema.meta.type, "heatmap-cells");
    assert.deepEqual(frame.schema.fields.map((field: { name: string }) => field.name), ["xMax", "yMin", "yMax", "count", "yLayout"]);
    for (const field of frame.schema.fields) { assert.deepEqual(field.labels, metric); }
    assert.deepEqual(frame.data.entities, [null, { NegInf: [0] }, { Inf: [3] }, null, null]);
  }
  assert.equal(range.schema.fields[0].config.interval, 1000);
  assert.deepEqual(range.data.values, [
    [2125, 2125, 2125, 2125, 4125], [null, -1, 0, 0, 4], [-1, 0, 0, null, 6], [2, 1, 1, 3, 0.5], [1, 2, 3, 0, 0],
  ]);
  assert.equal(instant.schema.fields[0].config, undefined);
  assert.deepEqual(instant.data.values, range.data.values.map((column: unknown[]) => column.slice(0, 4)));
  assert.deepEqual(floats.data.values, [[1000], [5]]);
  assert.deepEqual(floats.schema.fields[1].labels, metric);
  assert.equal(exemplars.schema.meta.dataTopic, "annotations");
  assert.deepEqual(exemplars.data.values, [[2100], [0], ["abcd"]]);
  assert.equal(exemplars.schema.fields[2].config.links[0].url, traceUrl);
});

test("malformed histogram cells fail only their query reference", async (t) => {
  const buckets = [
    [4, "0", "1", "1"], [0, "0", "1"], [0, "NaN", "1", "1"], [0, "1", "-1", "1"], [0, "0", "1", {}],
    [3, "-2", "2", "NaN"],
  ];
  const url = await upstream(t, (req, res) => {
    const index = Number(new URL(req.url!, "http://localhost").searchParams.get("query"));
    const histogram = [2, { count: "1", sum: "NaN", buckets: [buckets[index]] }];
    res.end(JSON.stringify({ status: "success", data: { resultType: "vector", result: [{ metric: {}, histogram }] } }));
  });
  const post = await grafana(t, url);
  const queries = buckets.map((_, i) => ({ datasource, refId: String(i), expr: String(i), instant: true }));
  const { results } = await (await post("/api/ds/query", { from: 0, to: 2000, queries })).json();
  for (const { refId } of queries.slice(0, -1)) {
    assert.equal(results[refId].status, 502);
    assert.equal(results[refId].errorSource, "downstream");
    assert.deepEqual(results[refId].frames, []);
  }
  const frame = results[5].frames[0];
  assert.deepEqual(frame.data.values, [[2000], [-2], [2], [null], [3]]);
  assert.deepEqual(frame.data.entities, [null, null, null, { NaN: [0] }, null]);
});
