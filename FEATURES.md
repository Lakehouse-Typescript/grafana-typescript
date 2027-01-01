# Grafana TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Manage dashboards

- Create dashboard resources through the server APIs and organize them into playlists.
- Store annotations, alerting resources and user preferences alongside dashboards.

## Connect data sources

- Register data source plugins and query handlers through `grafana-typescript/plugins`.
- Set response budgets for queries before returning results to the caller.

## Embed the application

- Start an app with `createGrafanaApp` and persist resource state in SQLite.
- Pass an existing database through the storage API and manage its lifetime in your application.

[Choose an entry point](GUIDE.md#choose-an-entry-point) · [Resource APIs](RESOURCES.md#resource-apis) · [Alerting resources](RESOURCES.md#alerting-resources) · [Annotation resources](RESOURCES.md#annotation-resources)
