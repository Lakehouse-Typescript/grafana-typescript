# Grafana TypeScript

Run a Grafana-compatible API server in Node.js to create dashboards, manage alerts and stream live data. SQLite keeps your dashboards and settings between restarts.

Node.js 22.14+ · [`grafana-typescript` on npm](https://www.npmjs.com/package/grafana-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Choose an administrator password by setting `GRAFANA_TYPESCRIPT_ADMIN_PASSWORD` before the first start. These commands install the server and bind it to `127.0.0.1`.

```sh
npm install grafana-typescript
GRAFANA_TYPESCRIPT_HOST=127.0.0.1 npx grafana
```

Check the SQLite connection from a second terminal.

```sh
curl --fail http://127.0.0.1:3000/api/health
```

When the database is ready, the health endpoint returns `"database":"ok"` in the JSON response. Press Ctrl+C in the server terminal to stop it.

## Command line

Use `npx grafana --help` for options and `npx grafana --version` to check the installed version.

Use `GRAFANA_TYPESCRIPT_PORT` to choose another dashboard port. The [traced search example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/traced-search.md) connects a dashboard to measurements from a vector query.

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `grafana` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/grafana" --version
```

## Guides

[Dashboard resources](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/RESOURCES.md#resource-apis) · [Alerting](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/RESOURCES.md#alerting-resources) · [Grafana Live](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/RESOURCES.md#grafana-live) · [Configuration](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/GUIDE.md#configuration) · [Development](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/GUIDE.md#development)

## Prometheus metrics

Set `GRAFANA_TYPESCRIPT_METRICS_PORT=9405` to serve `/metrics` on loopback.
Embedded applications can set `server.metricsPort: 0` and read `app.metricsPort`
after startup. Divide the rate of `grafana_http_request_duration_seconds_sum`
by the rate of `grafana_http_request_duration_seconds_count` for mean latency.
`grafana_datasource_request_failures_total` counts HTTP errors on datasource and
query routes.
