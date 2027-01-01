# Grafana resource APIs and live streams

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md) · [Guide](GUIDE.md)

- [Resource APIs](#resource-apis)
- [Alerting resources](#alerting-resources)
- [Annotation resources](#annotation-resources)
- [Playlist resources](#playlist-resources)
- [Preference resources](#preference-resources)
- [Starred resources](#starred-resources)
- [Correlation resources](#correlation-resources)
- [Investigation resources](#investigation-resources)
- [Historian API](#historian-api)
- [Global search](#global-search)
- [Logs Drilldown resources](#logs-drilldown-resources)
- [User storage resources](#user-storage-resources)
- [Short URL resources](#short-url-resources)
- [Notification resources](#notification-resources)
- [Plugin resources](#plugin-resources)
- [Grafana Live](#grafana-live)

## Resource APIs

API discovery is available at `/apis`, at each group path such as `/apis/folder.grafana.app`, and as Kubernetes aggregated discovery when requested with `Accept: application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList`. Discovery reflects the groups and versions enabled by the app's backing stores and includes their namespaced resources and subresources.

Advisor resources are available through `advisor.grafana.app/v0alpha1`. Check and CheckType resources include CRUD, status, registration, retry processing, and Grafana's bundled translations across 19 locales. Configure an `AdvisorCheckProvider` to supply check definitions and reports from the services available to the application.

Provisioning Connection, Job, and Repository resources provide namespaced CRUD, selectors, search, status, and both `v1beta1` and `v0alpha1` API versions. Inline secure values are encrypted at rest with `GRAFANA_TYPESCRIPT_SECRET_KEY` and returned as secure-value references. Provisioning namespace settings and resource statistics are supplied by a `ProvisioningQueryProvider`. Local repository tests validate paths against the explicit directory allow-list configured with `GRAFANA_TYPESCRIPT_PROVISIONING_LOCAL_REPOSITORY_PATHS`. Local file actions support JSON and YAML resources, classic dashboard JSON, and managed folder manifests. Existing local directories keep their current contents and use deterministic folder IDs derived from the repository name and path during synchronization. Nested resource permissions follow those folder IDs, and new directories receive managed `_folder.json` manifests. Classic dashboard files use the `dashboard.grafana.app/v0alpha1` file shape and synchronize as v2 Dashboard resources, retaining classic snapshots for legacy dashboard responses. Local repository file listings and raw Markdown reads use the stored directory. Local file reads and Provisioning file write requests use a 5 MiB limit by default, configurable with `GRAFANA_TYPESCRIPT_PROVISIONING_MAX_FILE_SIZE_BYTES`. Set the value to `0` for an unlimited size. Git-backed actions including repository files, history, references, rendering, jobs, tests, and webhooks are available through a `ProvisioningActionProvider`. Action providers can use `getSecureValues(resource, name)` to read decrypted inline values alongside references for externally managed secrets.

Folder and dashboard resources use Grafana's namespaced `/apis` structure. The resource APIs provide folder v1 and v1beta1, dashboard v2, v2beta1, and v2alpha1, notebook v2beta1, and variable v2beta1 and v2 CRUD, generated names, labels and annotations, list selectors and cursor pagination, resource-version conflict detection, folder nesting, and Basic Auth, browser-session, or service-account bearer access.

```text
/apis/folder.grafana.app/v1/namespaces/{namespace}/folders
/apis/dashboard.grafana.app/v2/namespaces/{namespace}/dashboards
/apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/dashboards
/apis/dashboard.grafana.app/v2alpha1/namespaces/{namespace}/dashboards
/apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/notebooks
/apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/variables
/apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/dashboardpreferences
/apis/dashboard.grafana.app/v2/namespaces/{namespace}/variables
```

The default organization uses the `default` namespace. Additional organizations use `org-{organizationId}`. Dashboard resources use Grafana's v2 schema with `elements`, `layout`, `variables`, and `timeSettings`. The v2beta1 and v2alpha1 dashboard APIs follow their pinned conversion paths while sharing dashboard records with v2.

Folder and dashboard access uses persisted user, team, and built-in organization-role grants. Folder grants inherit through nested folders for dashboards and resources with a `grafana.app/folder` annotation, including the General folder for dashboards with the folder annotation unset. Grants add up along the folder chain, so a grant on a dashboard or a nested folder can only give more access. The access that comes with an organization role, Edit for Editors and View for Viewers, applies until grants are stored at the top of the chain, which then replace it. The top is the outermost folder, or the dashboard itself for a dashboard at the root. Organization administrators always have full access. The same rules cover library panels. Notebooks and unscoped variables use organization-role access. Native dashboard resources include per-user access information, and folder and dashboard `/access` subresources return Grafana-shaped access details. The legacy folder and dashboard permissions routes provide permission listings and replacement updates, while resource operations enforce the resulting access level. Variable names derive from `spec.spec.name`, with the folder UID appended when a folder annotation is set.

Dashboard defaults are stored through `dashboard.grafana.app/v2beta1` DashboardPreferences. The `namespace` tier provides organization defaults, `folder-{folderUID}` tiers follow folder access, and `user-{uid}` tiers belong to the named user. Removing a folder or user also clears its preference tier. The merged endpoint resolves user preferences, the selected folder and its ancestors, then organization preferences, and reports the source tier for each resolved field. Its `includeUser` query parameter defaults to `true`. The instance minimum refresh interval uses `GRAFANA_TYPESCRIPT_DASHBOARDS_MIN_REFRESH_INTERVAL`, which defaults to `5s` and accepts an empty value to disable the minimum. Applications can provide per-namespace overrides through `dashboardMinimumRefreshIntervalProvider`, with the instance setting as the fallback. The home-dashboard endpoint follows configured preferences and can serve a classic or native dashboard from `GRAFANA_TYPESCRIPT_DEFAULT_HOME_DASHBOARD_PATH` as its file-backed fallback.

```text
/apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/dashboardpreferences
/apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/dashboardpreferences/{name}
/apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/dashboardpreferences/merged?folder={folderUID}&includeUser=false
```

Legacy `/api/folders` routes provide nested folder listing, UID and numeric-ID lookup, creation, version-checked title updates, moves, and cascading deletion. Folder deletion removes nested folders, dashboards, rule sequences, and unconnected library panels. Add `forceDeleteRules=true` to include folder-scoped alert and recording rules. Connected library panels stay protected. Numeric folder IDs are stored alongside the namespaced folder resources for stable legacy responses.

```text
/apis/folder.grafana.app/v1/namespaces/{namespace}/folders/{uid}/access
/apis/dashboard.grafana.app/v2/namespaces/{namespace}/dashboards/{uid}/access
/api/folders/{uid}/permissions
/api/dashboards/uid/{uid}/permissions
```

Legacy dashboard routes `/api/dashboards/uid/{uid}` and `/api/dashboards/db` share the v2 dashboard records. UID reads default to classic JSON and accept an `apiVersion` query for v2 content. Saves accept classic dashboard JSON or a v2 resource envelope, with version checks and the `overwrite` flag. Classic panels, row layouts, queries, variables, annotations, links, and time settings are mapped into v2 resources. Datasource names and UIDs resolve against the current organization, and query references preserve Grafana’s default, mixed-panel, and expression behavior. Plugin migration metadata and field configuration are carried through conversion, a generation-keyed representation preserves classic JSON reads, and numeric dashboard IDs remain stable across v2 edits.

The legacy `/api/dashboards/home` route resolves the merged user, team, organization, and instance preferences for a signed-in user. It returns a `redirectUri` for the preferred existing dashboard UID or configured home page, and can serve a classic or native dashboard from the configured default dashboard JSON file.

Dashboard history records native v2, classic JSON, and v2-envelope saves. The legacy `/api/dashboards/uid/{uid}/versions` routes list paginated snapshots and return individual versions, while `/restore` restores a snapshot as a new dashboard generation with its folder membership retained.

The legacy `/api/search` routes search readable folders and dashboards by title, type, tags, starred state, dashboard IDs or UIDs, and folder IDs or UIDs. Results support alphabetical sorting, page-based pagination, edit-access filtering, and Grafana-shaped folder, URL, tag, and star fields. Organization Admins can use the `deleted=true` filter.

The authenticated `/api/frontend/settings` route returns Grafana-shaped bootstrap settings for build identity, app URL, organization namespace, authentication, signup, snapshots, and readable data sources. Datasource entries use the proxy URL where configured and expose secure-field flags. The `/api/frontend/assets` route returns stable SHA-256 hashes for the server build and installed plugin versions, alongside the flag and static-asset inventory hashes.

```text
/api/search
/api/search/sorting
/api/frontend/settings
/api/frontend/assets
```

Dashboard snapshots use shared SQLite-backed records across native `dashboard.grafana.app/v0alpha1` and legacy routes. Snapshot creation accepts a dashboard payload, optional expiry, and display name. Public reads return the dashboard with snapshot metadata, while resource reads keep dashboard data and delete credentials in dedicated routes. Creator-scoped lists and owner- or dashboard-permission-aware deletion follow Grafana's snapshot access model. Snapshot sharing is enabled by default and can be configured with `GRAFANA_TYPESCRIPT_SNAPSHOTS_ENABLED`. Set `GRAFANA_TYPESCRIPT_ENABLE_KUBERNETES_SNAPSHOTS=true` to enable the native API and `GRAFANA_TYPESCRIPT_SNAPSHOT_PUBLIC_MODE=true` to enable anonymous legacy creation and deletion by delete key. A snapshot link opens for anyone who has its key, whichever organization they belong to. Deleting a snapshot by that public key always requires a signed-in user.

```text
/apis/dashboard.grafana.app/v0alpha1/namespaces/{namespace}/snapshots
/apis/dashboard.grafana.app/v0alpha1/namespaces/{namespace}/snapshots/create
/apis/dashboard.grafana.app/v0alpha1/namespaces/{namespace}/snapshots/{name}/dashboard
/apis/dashboard.grafana.app/v0alpha1/namespaces/{namespace}/snapshots/{name}/deletekey
/api/snapshots
/api/snapshots/{key}
/api/snapshots-delete/{deleteKey}
/api/dashboard/snapshots
```

The legacy `/api/dashboards/tags` route returns a Grafana-shaped tag cloud for readable dashboards across native v2 and classic saves, counting each tag once per dashboard.
The legacy `/api/dashboards/ids/{ids}` route converts readable dashboard IDs to UIDs while keeping the requested order and repeated IDs.

Library panels are available through namespaced `dashboard.grafana.app/v0alpha1` and `dashboard.grafana.app/v1beta1` resources. The alpha API exposes Grafana's flat typed panel model, and the beta API exposes a nested panel definition. Both versions share stored panel data and preserve settings during cross-version reads and writes, including alpha `status.missing` values. The legacy `/api/library-elements` routes provide create, read, search, update, delete, and dashboard-connection responses with version checks. Classic dashboard conversion reads library definitions for repeat settings, while dashboard-level repeat settings take precedence for an individual library panel instance.

```text
/apis/dashboard.grafana.app/v0alpha1/namespaces/{namespace}/librarypanels
/apis/dashboard.grafana.app/v1beta1/namespaces/{namespace}/librarypanels
/api/library-elements
/api/library-elements/{uid}
/api/library-elements/{uid}/connections
```

## Alerting resources

Grafana alerting resources support `rules.alerting.grafana.app/v1beta1` and the `v0alpha1` compatibility API. Alert rules, recording rules, and rule sequences share stored records across versions, including sequence field conversion and default notification routing. Both versions support create, read, update, patch, individual and collection delete, list selectors, search predicates, facets, sorting, pagination, resource-version concurrency, and status subresources. The alpha API also provides singleton Config resources, per-kind rule search routes, and provider-backed hybrid alert search when enabled. Alert rules validate query expressions, evaluation settings, notification routing, labels, annotations, and panel references. Recording rules validate metric names and target data sources. Rule sequences validate same-folder rule references and keep each rule in at most one sequence. Folder labels are derived from each resource's `grafana.app/folder` annotation.

```text
/apis/rules.alerting.grafana.app/v1beta1/namespaces/{namespace}/alertrules
/apis/rules.alerting.grafana.app/v1beta1/namespaces/{namespace}/recordingrules
/apis/rules.alerting.grafana.app/v1beta1/namespaces/{namespace}/rulesequences
```

Rule status can be read and updated through each resource's `/status` subresource. The stored status shape follows Grafana's health, evaluation, and operator-state fields. An `AlertRuleEvaluationProvider` can supply data-source and expression results to the in-process scheduler. It receives each rule, its scheduled evaluation time, prior instance snapshots, and an abort signal, then returns per-instance labels, states, values, and errors. `DataSourceAlertRuleEvaluationProvider` runs registered datasource query executors and evaluates Grafana-style reduce, threshold, math, resample, classic-condition, and SQL expressions. Math expressions support arithmetic, comparisons, boolean operators, Grafana query references, Grafana's numeric functions, label-compatible joins, and matching timestamps. SQL expressions query converted data-source frames with MySQL-like `SELECT` syntax, CTEs, joins, aggregate functions, and common string and math functions. String helpers include `CHAR_LENGTH`, `LCASE`, `UCASE`, `MID`, `POSITION`, `ASCII`, `ORD`, `ELT`, `FROM_BASE64`, and MySQL-compatible `QUOTE`. Type conversion supports MySQL types through `CAST` and `CONVERT`, with common UTF-8, ASCII, Latin-1, and binary character sets. Numeric helpers include `ATAN` with one or two arguments, MySQL-style `LOG`, `COT`, `CONV`, `TRUNCATE`, `FORMAT`, and `RAND`. Seeded `RAND` calls produce MySQL-compatible repeatable sequences. Regex helpers include `REGEXP`, `REGEXP_LIKE`, `REGEXP_SUBSTR`, `REGEXP_REPLACE`, and `REGEXP_INSTR`, with RE2-style restrictions. JSON helpers cover extraction, construction, merging, modification, search, comparison, aggregation, and relational projection through functions such as `JSON_EXTRACT`, `JSON_VALUE`, `JSON_ARRAY_APPEND`, `JSON_MERGE_PATCH`, `JSON_CONTAINS`, `JSON_OVERLAPS`, `JSON_SEARCH`, `JSON_ARRAYAGG`, `JSON_OBJECTAGG`, and `JSON_TABLE`. `JSON_TABLE` supports `BIT`, `ENUM`, and `SET` types alongside numeric, text, binary, JSON, date, and time scalar columns, ordinality, typed `PATH` and `EXISTS PATH` columns, nested paths, sibling nested paths, and `ON EMPTY` and `ON ERROR` handling. Date and time helpers cover parsing, formatting, interval arithmetic, date-part extraction, week calculations, Unix timestamps, and elapsed-time conversions through the Grafana allowlisted functions. Date and time conversions use UTC, and weekday and month names use English. `IF()` and `GROUP_CONCAT` ordering and separators are also supported. Operators follow MySQL: `/` keeps fractions, `||` means OR, and text compared with a number is compared as a number. Time columns hold UTC values such as `2024-01-01 13:00:00`. SQL runs on a read-only copy of the data in a separate process, which is stopped when a query exceeds its time limit, with configurable input-cell, output-cell, query-length, and timeout limits. The defaults allow 100,000 input and output cells, 10,000 SQL characters, and a 10-second execution window. Setting a SQL limit to `0` disables that limit. When the output limit truncates a query, the provider result includes complete rows through the configured cell limit and a warning. Configure `enableBuiltInAlertRuleEvaluation: true` on `createGrafanaApp` to start this provider with the app, or pass a custom `alertRuleEvaluationProvider` for a tailored evaluation pipeline. Providers return an explicit `NoData` instance for an empty evaluation. Prior instances omitted from a result follow the configured missing-series resolution count, which defaults to two missed intervals. Instance snapshots persist in SQLite when the app uses `SqliteDatabase`. Threshold expressions support a separate recovery threshold. The scheduler evaluates up to eight rules at once, and each evaluation has its own 30-second timeout so the others can continue. It applies pending periods, no-data and execution-error policies, keep-firing periods, missing-series resolution, and aggregate rule status updates, then stops during app shutdown.

Alerting Config resources support external ruler synchronization. An `ExternalRulerSyncProvider` validates datasource UIDs and applies imported rule sets, while the app schedules each organization using its configured poll interval and records the latest result, source, hash, root folder, and condition. Set `GRAFANA_TYPESCRIPT_EXTERNAL_RULER_UID` to select an operator-managed source for every organization.

## Annotation resources

Grafana annotation resources are available through both `annotation.grafana.app/v0alpha1` and `annotation.grafana.app/v1beta1`. The versions share stored annotations and legacy numeric IDs. Native resources provide CRUD, list selectors, SearchQuery search, time and dashboard filters, tag and scope filters, creator filters, pagination, immutable event-time and dashboard fields, and status subresources. The versioned `/search`, `/tags`, and `/graphite` routes provide annotation-specific lookup, tag aggregation, and Graphite event creation.

The legacy `/api/annotations` routes provide create, list, read, update, patch, delete, Graphite event creation, tag lookup, and mass deletion. Legacy data and user metadata remain available through these routes, with numeric IDs preserved alongside the native resource names. Dashboard annotations follow the dashboard's inherited folder access.

Native deletion records `metadata.deletionTimestamp`, keeps the legacy numeric ID associated with the annotation, and returns 410 for named reads and updates. Ordinary lists, tags, and search results contain live annotations, while the versioned search route can include tombstones with `deleted=include` or select them with `deleted=only`. Legacy delete and mass-delete routes remove the stored annotation and its numeric ID.

```text
/apis/annotation.grafana.app/v0alpha1/namespaces/{namespace}/annotations
/apis/annotation.grafana.app/v1beta1/namespaces/{namespace}/annotations
/apis/annotation.grafana.app/v1beta1/namespaces/{namespace}/search
/apis/annotation.grafana.app/v1beta1/namespaces/{namespace}/tags
/apis/annotation.grafana.app/v1beta1/namespaces/{namespace}/graphite
/api/annotations
/api/annotations/graphite
/api/annotations/mass-delete
```

## Playlist resources

Grafana playlist resources are available through `playlist.grafana.app/v0alpha1` and `playlist.grafana.app/v1`. Both versions share playlists with an ordered list of dashboard-by-tag, dashboard-by-UID, or dashboard-by-ID items, plus playlist and per-item intervals. The native APIs provide CRUD, list selectors, SearchQuery search, facets, pagination, and status subresources.

The legacy `/api/playlists` routes provide search, read, create, update, delete, and item lookup from the same stored playlists. Numeric IDs remain associated with playlist UIDs across native and legacy requests.

```text
/apis/playlist.grafana.app/v0alpha1/namespaces/{namespace}/playlists
/apis/playlist.grafana.app/v1/namespaces/{namespace}/playlists
/apis/playlist.grafana.app/v1/namespaces/{namespace}/playlists/search
/api/playlists
/api/playlists/{uid}
/api/playlists/{uid}/items
```

## Preference resources

Preferences are available through `preferences.grafana.app/v1` and `preferences.grafana.app/v1alpha1`, with shared user, team, and organization records. Owners are named `user-{uid}`, `team-{uid}`, and `namespace`. Users manage their own preferences, team members can read team preferences, team administrators and organization administrators can change them, and organization administrators manage organization preferences.

The native `preferences/merged` endpoint combines user, the first 25 teams sorted by UID, organization, and configured defaults in that order. Its `preferences.grafana.app/source` annotation lists the stored resources used in the result. The legacy `/api/user/preferences`, `/api/org/preferences`, and `/api/teams/{teamId}/preferences` routes read and update the same records. Legacy dashboard IDs are resolved to dashboard UIDs when preferences are saved.

```text
/apis/preferences.grafana.app/v1/namespaces/{namespace}/preferences
/apis/preferences.grafana.app/v1/namespaces/{namespace}/preferences/{name}
/apis/preferences.grafana.app/v1/namespaces/{namespace}/preferences/merged
/apis/preferences.grafana.app/v1alpha1/namespaces/{namespace}/preferences
/api/user/preferences
/api/org/preferences
/api/teams/{teamId}/preferences
```

## Starred resources

`collections.grafana.app/v1alpha1` stores each user’s starred resource names in a `Stars` resource named `user-{uid}`. The API supports owner-scoped reads and writes, organization administrator management, and add/remove routes for individual starred items.

The legacy `/api/user/stars` and dashboard star POST/DELETE routes use the same stored `Stars` resources.

```text
/apis/collections.grafana.app/v1alpha1/namespaces/{namespace}/stars
/apis/collections.grafana.app/v1alpha1/namespaces/{namespace}/stars/{user-uid}
/apis/collections.grafana.app/v1alpha1/namespaces/{namespace}/stars/{user-uid}/update/{group}/{kind}/{id}
/api/user/stars
/api/user/stars/dashboard/uid/{uid}
```

## Correlation resources

`correlations.grafana.app/v0alpha1` stores query and external correlations between data sources. Resources support namespaced CRUD, collection deletion, source and target field selectors, and datasource labels derived from the source reference and `grafana.app/managedBy` annotation. Data-source references preserve their upstream string-based group and name values.

```text
/apis/correlations.grafana.app/v0alpha1/namespaces/{namespace}/correlations
/apis/correlations.grafana.app/v0alpha1/namespaces/{namespace}/correlations/{name}
```

## Investigation resources

`investigations.grafana.app/v0alpha1` stores namespaced `Investigation` and `InvestigationIndex` resources. Both kinds support create, read, update, patch, list, and collection deletion, with nested validation for profiles, view modes, collectables, time ranges, summaries, and operator status. Datasource UIDs and profile fields are preserved as resource references.

```text
/apis/investigations.grafana.app/v0alpha1/namespaces/{namespace}/investigations
/apis/investigations.grafana.app/v0alpha1/namespaces/{namespace}/investigationindexes
```

## Historian API

`historian.alerting.grafana.app/v0alpha1` provides alert-state history and notification-history queries through an injected `HistorianQueryProvider`. The provider receives the authenticated identity and validated query inputs. Its `Dummy` resource supports namespaced CRUD, search, collection deletion, and status updates.

Legacy annotation reads can include alert-state history from a configured Loki instance. Loki responses use Grafana's state-history log format, and dashboard-scoped entries follow the same dashboard access checks as stored annotations.

```text
/apis/historian.alerting.grafana.app/v0alpha1/alertstate/history
/apis/historian.alerting.grafana.app/v0alpha1/notification/query
/apis/historian.alerting.grafana.app/v0alpha1/notifications/queryalerts
/apis/historian.alerting.grafana.app/v0alpha1/namespaces/{namespace}/dummys
```

## Global search

The namespaced `search.grafana.app/v0alpha1` API searches stored folders, dashboards, notebooks, variables, and playlists across resource types. Search queries support text, field filters, folder-tree filtering, label selectors, sorting, facets, access checks, and continuation tokens. Results honor resource access checks and include readable folder paths where available. Enable the API with `GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_SEARCH_API=true`.

```text
/apis/search.grafana.app/v0alpha1/namespaces/{namespace}/global/search
```

Global hybrid search is available at `/apis/search.grafana.app/v0alpha1/namespaces/{namespace}/global/search/hybrid` when `GRAFANA_TYPESCRIPT_ENABLE_GLOBAL_HYBRID_SEARCH_API=true` and a `globalHybridSearchProvider` is supplied to `createGrafanaApp`. Requests can name resource types explicitly, or the provider can supply `defaultResources`. The provider receives the validated query and authenticated identity, applies read access, then returns ranked results with matching text chunks. It can use a semantic index, reranker, or another configured search service.

## Logs Drilldown resources

Logs Drilldown settings are available through `logsdrilldown.grafana.app/v1alpha1`, including the `LogsDrilldown` and `LogsDrilldownDefaults` resources. The `v1beta1` API stores default columns and labels. All four kinds support namespaced resource operations, collection deletion, and operator status subresources.

```text
/apis/logsdrilldown.grafana.app/v1alpha1/namespaces/{namespace}/logsdrilldowns
/apis/logsdrilldown.grafana.app/v1alpha1/namespaces/{namespace}/logsdrilldowndefaults
/apis/logsdrilldown.grafana.app/v1beta1/namespaces/{namespace}/logsdrilldowndefaultcolumns
/apis/logsdrilldown.grafana.app/v1beta1/namespaces/{namespace}/logsdrilldowndefaultlabels
```

## User storage resources

`userstorage.grafana.app/v0alpha1` stores string-keyed plugin data under resources named `<service>:<user_uid>`. Owners manage their own records, and server administrators can manage and list all records.

```text
/apis/userstorage.grafana.app/v0alpha1/namespaces/{namespace}/user-storage
/apis/userstorage.grafana.app/v0alpha1/namespaces/{namespace}/user-storage/{service}:{user_uid}
```

## Short URL resources

Short URLs are available through `shorturl.grafana.app/v1beta1`. Signed-in users can create, read, and resolve links. Organization administrators can list, search, update, and delete them, including status updates. Short URL paths stay within the configured Grafana root URL and preserve its subpath. The legacy `/api/short-urls` create/read routes and `/goto/{uid}` redirect route use the same records.

```text
/apis/shorturl.grafana.app/v1beta1/namespaces/{namespace}/shorturls
/apis/shorturl.grafana.app/v1beta1/namespaces/{namespace}/shorturls/{name}
/apis/shorturl.grafana.app/v1beta1/namespaces/{namespace}/shorturls/{name}/goto
/api/short-urls
/api/short-urls/{uid}
/goto/{uid}
```

## Notification resources

Grafana's `notifications.alerting.grafana.app/v1beta1` and `v0alpha1` APIs provide notification configuration, inhibition rules, routing trees, template groups, time intervals, and contact-point receivers over shared records. These resources support namespaced CRUD, patches, list selectors, SearchQuery predicates, facets, sorting, pagination, resource-version concurrency, and status access for notification configuration. The integration-type schema route serves Grafana's pinned provider catalog. Receiver secret fields are encrypted at rest with `GRAFANA_TYPESCRIPT_SECRET_KEY` and returned through `secureFields` flags. Receiver test requests dispatch through `ReceiverIntegrationTestRegistry` adapters, with per-adapter timeouts and secret-redacted error responses.

```text
/apis/notifications.alerting.grafana.app/v0alpha1/namespaces/{namespace}/configs
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/configs
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/inhibitionrules
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/routingtrees
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/receivers
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/receivers/{name}/test
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/integrationtypeschemas
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/templategroups
/apis/notifications.alerting.grafana.app/v1beta1/namespaces/{namespace}/timeintervals
```

## Plugin resources

Plugin installation records are available through `plugins.grafana.app/v0alpha1` and support namespaced create, read, update, patch, delete, collection deletion, selectors, pagination, resource versions, and operator status. Installation changes require an organization administrator or server administrator. Plugin metadata is computed from the configured `PluginMetadataProvider` and returned through the read-only `metas` resource. `PluginMetaRegistry` provides a ready-to-use metadata provider for in-process integrations. For each unresolved metadata entry, list responses explain the reason in `status.resolution`. The legacy `GET /api/plugins` route presents metadata-backed Plugin resources as Grafana plugin-list entries and supports type, embedded-plugin, core-plugin, and enabled filters.

```text
/apis/plugins.grafana.app/v0alpha1/namespaces/{namespace}/plugins
/apis/plugins.grafana.app/v0alpha1/namespaces/{namespace}/plugins/{name}/status
/apis/plugins.grafana.app/v0alpha1/namespaces/{namespace}/metas
/apis/plugins.grafana.app/v0alpha1/namespaces/{namespace}/metas/{name}
```

Service accounts use Grafana's `/api/serviceaccounts` endpoints and the `iam.grafana.app/v0alpha1` resource API for creation, search, updates, token management, and deletion. IAM service-account resources support namespaced CRUD, persisted labels and annotations, Kubernetes-style label selectors, cursor pagination, resource-version checks, roles, and named token subresources. Token keys are returned at creation and stored as SHA-256 hashes. Set `secondsToLive` to a positive number for an expiry, or use the default `0` for a non-expiring token.

## Grafana Live

Grafana Live provides authenticated Centrifuge-style WebSocket connections at `/api/live/ws` and `/apis/live.grafana.app/v1alpha1/namespaces/{namespace}/ws`. The namespaced route checks that the requested namespace matches the authenticated user's organization. When a browser sends an Origin header, its host must match the request's own host, or the origin must match `GRAFANA_TYPESCRIPT_ROOT_URL`. Incoming message frames support up to 8 MiB. Send `connect` within 15 seconds of opening the connection. The server pings each client every 25 seconds and allows 8 seconds for a reply. Exceeding either deadline closes the connection. One connection can hold 128 subscriptions.

`GRAFANA_TYPESCRIPT_LIVE_MAX_CONNECTIONS` limits regular Live WebSocket clients per server instance and defaults to Grafana's 100. Set it to `0` to disable regular Live WebSocket connections, or `-1` to allow unlimited connections. Managed-stream push WebSockets continue to use their provider authorization.

`GRAFANA_TYPESCRIPT_LIVE_CLIENT_QUEUE_MAX_SIZE` keeps queued outbound data per regular Live WebSocket within a configured limit and defaults to Grafana's 4 MiB. The server closes a client when a new message would take its pending output beyond the limit.

`POST /api/live/publish` accepts a channel and JSON data. Subscriptions and publications are isolated by the user's API namespace. The built-in `grafana/dashboard/uid/{uid}` channel checks dashboard read access when subscribing and dashboard write access for `editing-started` events. `LiveChannelRegistry` adds handlers for other channel scopes and streams. Applications can pass a registry through `liveChannelRegistry`, or pass a `GrafanaLiveService` through `liveService` and publish server events with `publishServer(namespace, channel, data)`.

`LivePluginStreamProviderRegistry` maps plugin IDs to providers for `plugin/{pluginId}/{path}` channels, and `LiveDataSourceStreamProviderRegistry` maps data-source types to providers for `ds/{uid}/{path}` channels. Providers receive the authenticated identity and channel context. Data-source providers also receive the stored data-source record and decrypted secure fields after query access is checked. `onSubscribe` may return initial data, `onPublish` handles client publications, and an optional `run` method can publish frames until its `AbortSignal` fires after the last subscriber leaves. Configure them with `livePluginStreamProviderRegistry` and `liveDataSourceStreamProviderRegistry`.

The `watch/{api-group}/{version}/{resource}[={name}]/{userUid}` scope streams changes to provisioning resources as `ADDED`, `MODIFIED`, and `DELETED` events. The user UID suffix scopes the channel to the authenticated user, and provisioning API discovery advertises the `watch` verb. A subscription can provide a `resourceVersion` to replay newer changes from the latest 1,024 in-process events. After a restart or when a version has aged out, list the resource again to establish a current version.

Managed-stream ingestion uses the built-in `InMemoryLivePushProvider` by default. It accepts Influx line protocol through `POST /api/live/push/{streamId}` and `GET /api/live/push/{streamId}`, converts metrics into Grafana data frames, publishes them on `stream/{streamId}/{measurement}`, and keeps the latest frame in process memory for subscriptions and stream listings. `gf_live_frame_format=labels_column` is the default conversion format, and `gf_live_frame_format=wide` groups metrics by measurement and timestamp. Integer fields retain the `int64` frame type and fractional fields use `float64`. Push requests accept up to 500 KiB.

Applications can supply a `LivePushProvider` to list active streams, authorize requests, add storage, or handle custom payloads. By default, organization administrators and server administrators can push. A provider can override this rule with a custom authorization check. Pipeline WebSocket messages sent to `GET /api/live/pipeline/push/{channel}` are dispatched to the provider with the channel, organization namespace, query values, and message bytes. Push WebSocket messages support up to 1 MiB.

```text
/api/live/ws
/api/live/publish
/api/live/push/{streamId}
/api/live/pipeline/push/{channel}
/api/live/list
/api/live/info/*
/apis/live.grafana.app/v1alpha1/namespaces/{namespace}/ws
```

The routes follow Grafana's pinned [Live API registration](https://github.com/grafana/grafana/blob/245bff35ca89776c537c1ed55b659210c4298789/pkg/api/api.go), [WebSocket service](https://github.com/grafana/grafana/blob/245bff35ca89776c537c1ed55b659210c4298789/pkg/services/live/live.go), and [namespaced WebSocket route](https://github.com/grafana/grafana/blob/245bff35ca89776c537c1ed55b659210c4298789/apps/live/pkg/app/websocket.go).

Data sources support Grafana's `/api/datasources` list, lookup, create, update, and delete routes, plus `/api/ds/query` and the namespaced `/apis/datasource.grafana.app/v0alpha1/namespaces/{namespace}/query` route with Grafana data-frame responses. Registered plugin types also expose shared datasource records through plugin-scoped `v0alpha1` resources. Access and query-conversion endpoints appear in every registered group, while query, health, resource, and proxy endpoints appear when their handlers are available. Each plugin group provides `/namespaces/{namespace}/queryconvert/name`, which validates the referenced datasource and returns the query objects unchanged.

Data-source access supports persisted `Query`, `Edit`, and `Admin` grants for users, service accounts, teams, and built-in organization roles. The `/api/access-control/datasources/{uid}` routes list and manage permissions, including service-account grants through `/serviceAccounts/{id}`. Permission routes accept `ds_type` to select a plugin when different data-source types share a UID, and grants remain scoped to each data-source record. Legacy UID routes also accept `ds_type`, while plugin-scoped resources use their API group and query requests use `datasource.type` to select the matching record. Data-source routes apply grants to reads, queries, health checks, resource calls, proxy calls, and updates.

```text
/apis/grafana-testdata-datasource.datasource.grafana.app/v0alpha1/namespaces/{namespace}/datasources
/apis/grafana-testdata-datasource.datasource.grafana.app/v0alpha1/namespaces/{namespace}/datasources/{uid}
```

The default `DataSourcePluginRegistry` includes TestData. Register installed plugin types with `DataSourcePluginRegistry` and pass it through `createGrafanaApp` to publish their resource groups. Native datasource resources support selectors, pagination, concurrency checks, labels, annotations, the `grafana.app/deprecatedInternalID` compatibility label, and encrypted inline secure values while sharing storage with the legacy API. Namespaced `/connections` discovery supports UID filtering and continuation-token pagination. `/query/sqlschemas` returns SQL-compatible columns and up to three sample rows per query. The default query registry includes TestData `csv_metric_values`, deterministic `random_walk`, and `random_walk_table` scenarios. Register additional data-source query executors with `DataSourceQueryRegistry` and pass the registry through `createGrafanaApp`. The legacy `/api/datasources/uid/{uid}/health` route includes the bundled TestData health check and supports registered type-specific plugin checkers, which return a status, message, and optional details. Register additional checkers with `DataSourceHealthRegistry`. Calls to `/api/datasources/uid/{uid}/resources/*` dispatch through registered plugin resource handlers, which receive the request method, path, query, and body, then return response headers, status, and body. Register handlers with `DataSourceResourceRegistry`. Calls to `/api/datasources/proxy/uid/{uid}/*` go to the configured source URL with the request body unchanged, and return its status, headers, and body. Proxied paths stay within the source URL’s path. To isolate data sources from Grafana’s own origin, Grafana strips cookies from proxy and resource responses and sets `Content-Security-Policy: sandbox`. Stored Basic Auth fields and `X-DS-Authorization` are applied to outbound requests. Read methods are available by default. Configure additional method and path rules with `DataSourceProxyRegistry`, which includes read-only POST routes for common Prometheus, Loki, and Elasticsearch endpoints. Executors, checkers, and resource handlers receive the data-source record and decrypted secure JSON fields. Secure JSON fields are encrypted at rest with `GRAFANA_TYPESCRIPT_SECRET_KEY` and represented by `secureJsonFields` in API responses. Configure a random key with at least 32 UTF-8 bytes before storing secure data-source fields.

Teams use Grafana's `iam.grafana.app/v0alpha1` resource API and compatible `/api/teams` routes over shared SQLite-backed records. Team search, team membership, member permissions, external group mappings, user-team lookups at `/api/user/teams` and `/api/users/{id}/teams`, optimistic concurrency, and pagination are available. Organization administrators manage teams and memberships, and team members can read their team details.

Current-organization and membership APIs use `/api/org` and `/api/user/orgs`. Server administrators can create and manage organizations through `/api/orgs`. Organization administrators can list, add, update, and remove members within their organization through `/api/orgs/{orgId}/users`, and can search members with Grafana's paginated `/api/orgs/{orgId}/users/search` route. Membership updates accept user IDs and UIDs, and role changes preserve at least one Admin in each organization.

Send `X-Grafana-Org-Id` to use another organization for a single request. It accepts organizations that the user belongs to, and server administrators can name any organization. Service accounts are limited to their own organization.

Five failed sign-ins for one login within five minutes block further attempts for that login until the five minutes have passed, as in Grafana. Set `GRAFANA_TYPESCRIPT_DISABLE_BRUTE_FORCE_LOGIN_PROTECTION=true` to turn this off.

### Check Live connection capacity

Open connections up to the configured limit, close one and reuse its slot.
The Live fixtures also check the outbound queue limit with a slow WebSocket
consumer.

```sh
node --import tsx --import ./test/support/fast-passwords.ts --test \
  test/live-api.test.ts
```
