# Grafana TypeScript — Dashboard and alerting APIs for Node.js

Create dashboards, manage alerts and stream live data through Grafana-compatible APIs. The TypeScript server stores dashboard resources and settings in SQLite.

Node.js 22.14+ · [`grafana-typescript` on npm](https://www.npmjs.com/package/grafana-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Start a local server on the loopback interface. Set `GRAFANA_TYPESCRIPT_ADMIN_PASSWORD` before the first run to choose the administrator password.

```sh
npm install grafana-typescript
GRAFANA_TYPESCRIPT_HOST=127.0.0.1 npx grafana
```

Check the database from a second terminal.

```sh
curl --fail http://127.0.0.1:3000/api/health
```

Look for `"database":"ok"` in the JSON response. Press Ctrl+C in the server terminal when you finish.

## Guides

[Dashboard resources](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/RESOURCES.md#resource-apis) · [Alerting](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/RESOURCES.md#alerting-resources) · [Grafana Live](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/RESOURCES.md#grafana-live) · [Configuration](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/GUIDE.md#configuration) · [Development](https://github.com/Lakehouse-Typescript/grafana-typescript/blob/main/GUIDE.md#development)
