# Grafana server configuration and development

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

- [Check server health](#check-server-health)
- [Choose an entry point](#choose-an-entry-point)
- [Query Prometheus and follow a trace](#query-prometheus-and-follow-a-trace)
- [Size query responses](#size-query-responses)
- [Resource cleanup](#resource-cleanup)
- [Narrow caught errors](#narrow-caught-errors)
- [Configuration](#configuration)
- [Platform areas](#platform-areas)
- [Compatibility reference](#compatibility-reference)
- [Development](#development)

## Check server health

The installed command is `grafana`. Its aliases are `grafana-ts` and `grafana-typescript`.

After [starting the server](README.md#quick-start), run this check to print the database status.

```sh
node --input-type=module <<'JS'
const response = await fetch('http://127.0.0.1:3000/api/health');
const { database } = await response.json();
console.log(database);
if (!response.ok || database !== 'ok') process.exitCode = 1;
JS
```

This example binds to loopback. The default account is `admin` / `admin`.
Set `GRAFANA_TYPESCRIPT_ADMIN_PASSWORD` before the first start to choose
your own password. Run `npx grafana --help` for the command-line options.

## Choose an entry point

Use `createGrafanaApp` from `grafana-typescript` to run the application.
Import `DataSourcePluginRegistry`, `DataSourceQueryRegistry` and the `DataSourceQueryExecutor`
type from `grafana-typescript/plugins` to develop a data source.
Import `SqliteDatabase`, `DataSourceStore` and the identity stores from
`grafana-typescript/storage` for persistence. The code that opens the database owns its lifetime.

## Query Prometheus and follow a trace

Register a Prometheus executor when starting the server. Each binding identifies a trusted organization, data-source UID and base URL. For GreptimeDB, use a base URL such as `http://127.0.0.1:4000/v1/prometheus` and optionally specify a `database` in the binding.

This example starts an in-memory Grafana server on loopback, registers the data source, then queries a running Prometheus server. Use an expression with exemplars in your data to see trace links.

```js
import {
  createDefaultDataSourceQueryRegistry, createPrometheusQueryExecutor,
  loadConfig, startGrafanaServer,
} from "grafana-typescript";

const source = { uid: "metrics", url: "http://127.0.0.1:9090" };
const dataSourceQueryRegistry = createDefaultDataSourceQueryRegistry().register(
  "prometheus",
  createPrometheusQueryExecutor({
    sources: [{
      ...source, organizationId: 1,
      traceUrl: "http://127.0.0.1:16686/trace/${__value.raw}",
    }],
  }),
);
const config = loadConfig({ GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:" });
config.server = { host: "127.0.0.1", port: 0 };
const app = await startGrafanaServer(config, { dataSourceQueryRegistry });
try {
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function post(path, body) {
    const response = await fetch(origin + path, {
      method: "POST", body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        authorization: "Basic " + Buffer.from("admin:admin").toString("base64"),
      },
    });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  }
  await post("/api/datasources", { ...source, name: "Metrics", type: "prometheus", access: "proxy" });
  const result = await post("/api/ds/query", {
    from: "now-5m", to: "now",
    queries: [{
      datasource: { uid: source.uid, type: "prometheus" },
      refId: "A", expr: "http_requests_total", intervalMs: 15000, exemplar: true,
    }],
  });
  console.dir(result.results.A.frames, { depth: null });
} finally {
  await app.close();
}
```

The executor uses [Prometheus HTTP queries](https://prometheus.io/docs/prometheus/latest/querying/api/) and returns [Grafana data frames](https://grafana.com/developers/plugin-tools/key-concepts/data-frames).

- A numeric range query returns one frame per series with millisecond `Time`, numeric `Value` and metric labels. The step accounts for `intervalMs`, `maxDataPoints` and both inclusive bounds. Non-finite samples appear as gaps.
- Native histograms return [heatmap cells](https://grafana.com/developers/dataplane/heatmap) for instant and range queries. Each populated bucket carries the timestamp (`xMax`), bounds (`yMin`, `yMax`), population (`count`) and Prometheus boundary code (`yLayout`). A range containing both floats and histograms returns separate frames with the same labels. Use `histogram_count()` and `histogram_sum()` for numeric totals.
- Set `queryType: "instant"` on a panel or an alert query to evaluate at the exact end time, even between range steps. You can also use `instant: true` in the model. Explicit model flags select the views, with `instant: true, range: true` requesting both.
- Set `exemplar: true` to fetch annotations across the range. Each label becomes a field. The optional `traceUrl` supplies the link on `trace_id`. Set `range: false` for exemplars alone.
- Built-in alerts, including SQL expressions, ignore exemplar annotations and heatmap cells. Mixed results keep their float samples. A query with only annotations or heatmap cells behaves like an empty result (`NoData`). To alert on a histogram, use a numeric PromQL expression such as `histogram_count(http_request_duration_seconds)`.
- Only matching proxy sources can query the configured URLs. The executor uses fixed GET endpoints, honors cancellation and reports errors by query reference. Set `timeoutMs` and `maxResponseBytes` alongside `sources` to adjust the defaults of 30 seconds per query and 8 MiB per decoded response.

## Size query responses

`maxDataPoints` tells the data source how many points the panel can display.
The query route defaults to 100. Each plugin decides how to sample its data.
The built-in random walk table uses the smallest of `maxDataPoints`, its own
point ceiling and the number of intervals in the requested time range.
A one-minute range with a one-second interval and `maxDataPoints: 20` yields
at most 20 points. Check the returned frame lengths when enforcing a
response budget across multiple queries or plugins.

## Resource cleanup

Use `using` with `SqliteDatabase` to call `close()` on scope exit. Use `await using`
with `AlertRuleEvaluator` to call `stop()` on scope exit. Use `using` with
`AlertingConfigSyncWorker` to call `stop()` on scope exit.

Declare the database before the workers so evaluation and configuration sync stop before
the database closes.

## Narrow caught errors

Import `isResourceStoreError` from `grafana-typescript` or
`grafana-typescript/errors`. `isResourceStoreError(error, 409)` narrows
`error.statusCode` to `409`. Pass `error` alone to match the class. Pass several values to match any one of them.

## Configuration

For a fresh SQLite database, choose a new file path. Startup creates the file
and accepts an initialized database with empty tables. If an existing file
has zero bytes, startup preserves it for inspection. Restore a verified backup
to resume service with your previous data.

On/off settings accept `true`, `1`, `t`, `yes`, `y`, and `on`, or `false`, `0`, `f`, `no`, `n`, and `off`, in any letter case. Choose one of these values for startup to succeed.

| Environment variable | Purpose |
| --- | --- |
| `GRAFANA_TYPESCRIPT_HOST` | Server host, default `0.0.0.0` |
| `GRAFANA_TYPESCRIPT_PORT` | Server port, default `3000` |
| `GRAFANA_TYPESCRIPT_ROOT_URL` | Public HTTP or HTTPS root URL, including any subpath. It is used in short URL redirects, links in emails, and the Live origin check. By default, email links use `http://localhost:{port}/` |
| `GRAFANA_TYPESCRIPT_DATABASE_PATH` | SQLite path, default `./data/grafana.db` |
| `GRAFANA_TYPESCRIPT_ADMIN_USER` | Initial administrator login, default `admin` |
| `GRAFANA_TYPESCRIPT_ADMIN_PASSWORD` | Initial administrator password, default `admin` |
| `GRAFANA_TYPESCRIPT_ADMIN_EMAIL` | Initial administrator email, default `admin@localhost` |
| `GRAFANA_TYPESCRIPT_SECRET_KEY` | Encryption key for data-source, notification receiver, and Provisioning resource secrets, at least 32 UTF-8 bytes |
| `GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS` | JSON array of absolute directories that may contain local Provisioning repositories |
| `GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES` | Maximum size in bytes for local repository files and Provisioning file write request bodies, defaulting to 5 MiB. Use `0` to disable the limit |
| `GRAFANA_TYPESCRIPT_DEFAULT_THEME` | Default interface theme for merged preferences, default empty |
| `GRAFANA_TYPESCRIPT_DEFAULT_TIMEZONE` | Default preference timezone, default `browser` |
| `GRAFANA_TYPESCRIPT_DEFAULT_WEEK_START` | Default first day of the week, default `browser` |
| `GRAFANA_TYPESCRIPT_DEFAULT_LANGUAGE` | Default preference language, default empty |
| `GRAFANA_TYPESCRIPT_HOME_PAGE` | Configured home URL for merged preferences, default empty |
| `GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_UID` | Configured home dashboard UID for merged preferences, default empty |
| `GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_PATH` | Path to the fallback home dashboard JSON file, default empty |
| `GRAFANA_TYPESCRIPT_DASHBOARDS_MIN_REFRESH_INTERVAL` | Minimum dashboard refresh interval, default `5s`. Use an empty value to disable the instance minimum. Per-namespace settings providers can override it. |
| `GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_SEARCH_API` | Enable the namespaced global search API, default `false` |
| `GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_HYBRID_SEARCH_API` | Enable provider-backed global hybrid search, default `false` |
| `GRAFANA_TYPESCRIPT_ENABLE_ALERTING_HYBRID_SEARCH` | Enable provider-backed alert-rule hybrid search, default `false` |
| `GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_URL` | Loki base URL for alert-state history reads |
| `GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_REMOTE_READ_URL` | Separate Loki read URL, used in preference to the base URL for alert-history queries |
| `GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_TENANT_ID` | Optional Loki tenant sent with alert-history queries |
| `GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_BASIC_AUTH_USERNAME` | Optional username for Loki alert-history basic authentication |
| `GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_BASIC_AUTH_PASSWORD` | Optional password for Loki alert-history basic authentication |
| `GRAFANA_TYPESCRIPT_ALERT_HISTORY_LOKI_MAX_QUERY_SIZE` | Maximum LogQL query size in bytes, default `65536` |
| `GRAFANA_TYPESCRIPT_DISABLE_INITIAL_ADMIN_CREATION` | Skip initial administrator creation when enabled, default `false` |
| `GRAFANA_TYPESCRIPT_ALLOW_ORG_CREATE` | Allow server administrators to create organizations, default `true` |
| `GRAFANA_TYPESCRIPT_BASIC_AUTH_ENABLED` | Enable Basic Auth, default `true` |
| `GRAFANA_TYPESCRIPT_DISABLE_BRUTE_FORCE_LOGIN_PROTECTION` | Turn off the block on a login after repeated failed sign-ins, default `false` |
| `GRAFANA_TYPESCRIPT_ANONYMOUS_ENABLED` | Enable the anonymous success response for `/api/login/ping` when enabled, default `false` |
| `GRAFANA_TYPESCRIPT_HIDE_VERSION` | Hide build identity from anonymous health requests when enabled, default `false` |
| `GRAFANA_TYPESCRIPT_LOGIN_COOKIE_NAME` | Session cookie name, default `grafana_session` |
| `GRAFANA_TYPESCRIPT_COOKIE_SECURE` | Mark the session cookie secure when enabled, default `false` |
| `GRAFANA_TYPESCRIPT_VERSION` | Build version reported by the health API |
| `GRAFANA_TYPESCRIPT_COMMIT` | Build commit reported by the health API |
| `GRAFANA_TYPESCRIPT_ENTERPRISE_COMMIT` | Optional enterprise build commit |

## Platform areas

Implementation work follows Grafana's platform shape across HTTP APIs, user and organization management, authentication and access control, folders and dashboards, data sources and query execution, alerting, provisioning, plugins, live features, persistent storage, and the web interface.

## Compatibility reference

The current source reference is Grafana `13.4.0-pre` at commit `245bff35ca89776c537c1ed55b659210c4298789`. The upstream HTTP API specifications, documentation, and implementation tests provide the behavior reference for each feature.

## Development

```sh
npm install
npm test
npm run lint
npm run typecheck
npm run build
npm run test:installed
npm start
```

`npm run test:installed` packs the project, installs the package in a temporary directory, and starts its `grafana-typescript` command. To run a single test file, use `npx tsx --import ./test/support/fast-passwords.ts --test test/user-api.test.ts`. The import lowers the cost of password hashes, which otherwise take most of the time.

The server listens on port `3000` and stores its SQLite database at `./data/grafana.db` by default. Configure its address, database path, build identity, anonymous ping access, anonymous version visibility, snapshot availability, native snapshot API access, external ruler UID, and initial administrator with the `GRAFANA_TYPESCRIPT_*` environment variables. Initial administrator defaults follow Grafana's `admin` login, `admin` password, and `admin@localhost` email.

Resource quota usage defaults to 1,000 resources for each namespace and group/resource pair. Configure overrides with `GRAFANA_TYPESCRIPT_QUOTA_OVERRIDES` as JSON using Grafana's `overrides` structure. A limit of `0` leaves the resource unlimited.

```json
{
  "overrides": {
    "default": {
      "quotas": {
        "dashboard.grafana.app/dashboards": { "limit": 1500 }
      }
    }
  }
}
```

Grafana's legacy usage quota APIs are enabled with `GRAFANA_TYPESCRIPT_QUOTAS_ENABLED=true` and default to disabled. Quota reads return organization targets for users, dashboards, data sources, API keys, and alert rules, plus each user's organization quota. Organization and user limit updates persist in SQLite. Enabled quotas are enforced when creating users, organization memberships, organizations, data sources, dashboards, and alert rules. The legacy `api_key` target reports zero usage while service-account tokens remain a separate resource.

Signup policy options are available from `GET /api/user/signup/options`. `GRAFANA_TYPESCRIPT_ALLOW_SIGN_UP`, `GRAFANA_TYPESCRIPT_VERIFY_EMAIL`, and `GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG` configure the signup and organization-assignment settings. They default to Grafana's disabled signup, disabled email verification, and enabled automatic organization assignment. `GRAFANA_TYPESCRIPT_AUTO_ASSIGN_ORG_ID` selects the automatic organization and defaults to `1`.

`GRAFANA_TYPESCRIPT_HIDDEN_USERS` accepts comma-separated login names to configure hidden-user visibility in compact lookups and organization-user lists and searches. Server administrators and each hidden user retain visibility of their own entries.

`GRAFANA_TYPESCRIPT_DISABLE_LOGIN` and `GRAFANA_TYPESCRIPT_DISABLE_LOGIN_FORM` configure Grafana's built-in sign-in and login-form behavior. Password recovery respects both settings, while external organization invitations respect the login-form setting.

`GRAFANA_TYPESCRIPT_USER_INVITE_MAX_LIFETIME_DURATION` configures pending invitation lifetime with Grafana duration units, a 24-hour default, and a 15-minute minimum.

`GRAFANA_TYPESCRIPT_VERIFICATION_EMAIL_MAX_LIFETIME_DURATION` configures signup and user email verification links with Grafana duration units and a one-hour default. When email verification is enabled and `userEmailVerificationProvider` is configured, profile email changes and email-like login changes complete after the recipient opens the verification link. The same provider can send a verification link for the current signed-in address.

Signup creates browser sessions and can deliver email verification links through `signupEmailProvider`. `passwordResetEmailProvider` delivers password recovery links with one-use codes. `organizationInviteEmailProvider` sends invitations to new and existing users. New organization invitations expire after 24 hours, can be reviewed or revoked by organization administrators, and can be accepted through the public invite completion endpoint. Invite records retain the correct inviter details for user and service-account administrators. Verified signups also receive matching pending organization memberships.

```text
GET /api/user/signup/options
POST /api/user/signup
POST /api/user/signup/step2
POST /api/user/email/start-verify
GET /user/email/update?code={code}
PUT /api/org/address
PUT /api/orgs/{orgId}/address
GET /api/org/users
POST /api/user/password/send-reset-email
POST /api/user/password/reset
GET /api/org/invites
POST /api/org/invites
PATCH /api/org/invites/{code}/revoke
DELETE /api/org/invites/{code}/revoke
GET /api/user/invite/{code}
POST /api/user/invite/complete
GET /api/org/quotas
GET /api/orgs/{orgId}/quotas
PUT /api/orgs/{orgId}/quotas/{target}
GET /api/orgs/{orgId}/users
POST /api/orgs/{orgId}/users
PATCH /api/orgs/{orgId}/users/{userId}
DELETE /api/orgs/{orgId}/users/{userId}
GET /api/orgs/{orgId}/users/search
GET /api/user/quotas
GET /api/admin/users/{id}/quotas
PUT /api/admin/users/{id}/quotas/{target}
```

The server exposes `GET /api/health`, `POST /login`, `POST /logout`, `GET /api/login/ping`, and `GET /api/user`. User APIs provide profile lookup and updates, password changes, active-organization switching, global search and pagination, organization membership lookup, user-session listing, revocation and rotation, and server-admin user creation, password management, permissions, disable, enable, logout, and deletion. Browser sessions can rotate through `POST /api/user/auth-tokens/rotate`, while `GET /user/auth-tokens/rotate` rotates a session and redirects to a safe local path. Instance-wide user and organization management accepts Basic Auth or browser sessions for server administrators, while self-service routes also support browser sessions. Organization APIs provide current-organization details, persisted address updates, membership lookup, role updates, member addition and removal, a user's organization list, and compact user lookups with UID, query, and limit support for organization, team, folder, and dashboard permission administrators. It reports database health and build identity, supports Grafana's anonymous version-hiding behavior, and uses a five-second database health cache. Startup creates the default organization and administrator in SQLite, with password hashes and session-token hashes stored in the database.

The current-organization user list returns Grafana's detailed user fields and supports query, limit, and exact user ID or UID filters.
