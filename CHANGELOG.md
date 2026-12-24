# Changelog

## Unreleased

### Before you upgrade

- On/off settings accept only the values listed in the README. The server no longer starts when one is misspelled. Before, a value such as `yes` was read as off, and `GRAFANA_TYPESCRIPT_BASIC_AUTH_ENABLED=0` left Basic Auth on.
- `GRAFANA_TYPESCRIPT_ROOT_URL` must be an absolute HTTP or HTTPS URL. Set it if you send emails, because links in emails no longer follow the request's Host header.
- Five failed sign-ins within five minutes block a login until the five minutes have passed. `GRAFANA_TYPESCRIPT_DISABLE_BRUTE_FORCE_LOGIN_PROTECTION=true` turns this off.
- Alert SQL follows MySQL more closely. `/` keeps fractions, `||` means OR (use `CONCAT()` to join text), `\` escapes `LIKE` wildcards, and text compared with a number is compared as a number. Check rules that relied on the earlier results.
- Alerts from a single series without labels no longer carry a `__name__` label, so they change identity once after the upgrade. Time values that alert SQL returns as labels look like `2024-01-01 13:00:00`.
- `v0alpha1` notification resources with an invalid spec are rejected with 422, as in `v1beta1`.
- Permissions stored on a top-level folder, or on a dashboard outside any folder, now replace the access that comes with the Editor and Viewer roles. Until now they could only add to it, so removing a role there had no effect. The first start adds the role access to permissions that are already stored, so nobody loses access. Remove those roles again wherever access should be limited.

### Security

- Keep data-source proxy requests below the data source's URL, and check the allow list against the path that is sent. Encoded paths could get around both.
- Send proxied and plugin responses with `Content-Security-Policy: sandbox`, and drop their cookies.
- Build links in password-reset, signup, and invitation emails from the configured URL instead of the Host header.
- Take the same time to answer for unknown logins and wrong passwords.
- Require a signed-in user to delete a snapshot by its public key.
- Keep short URL redirects inside Grafana.
- Stop returning SQL and other internal messages with errors.
- Stop alert SQL that runs past its time limit. It kept using a processor core after the timeout. A deeply nested query could block the server, and one that ran out of memory could crash it.
- Apply folder permissions to library panels, to collection deletes, and to status and subresource writes. Moving a dashboard or folder to the top level needs write access there.
- Check files written through Provisioning repositories against the access rules of the resource they contain. Stars, preferences, and other records that belong to one user can no longer be written this way.
- Refuse search patterns, selectors, and nested documents that could block the server.

### Added

- Accept `X-Grafana-Org-Id` on every API, not only on data sources.
- Accept an email address as the login with Basic Auth.
- Add `--help` and `--version` to the `grafana-typescript` command.
- Read relative times with months, years, rounding, and several steps, such as `now-1M`, `now/d`, and `now-1d/d+8h`.
- Ping Grafana Live clients, and close connections that stop answering or never connect.
- Support recovery thresholds in alert threshold expressions.
- Show inherited and default entries in folder and dashboard permission lists.
- Convert classic dashboards that keep their panels in `rows`.

### Fixed

- Start the server when `grafana-typescript` runs through npm's link, as `npx grafana-typescript` does. In 0.1.0 it exited without doing anything.
- Answer the same with and without a trailing slash. `/api/org` returned 404.
- Accept Live connections from a browser that opened the server at its own address and port.
- Forward form-encoded, newline-delimited, and other request bodies through the data-source proxy unchanged, and allow responses that take longer than 30 seconds to stream.
- Open snapshot links for users of other organizations.
- Match annotation tags as `key:value`, and search tags by any part of their text.
- Use the first value of a repeated query parameter instead of failing.
- Find resources whose names are longer than 100 characters.
- Stop within about a second when a WebSocket client does not answer.
- Keep the server responsive while it checks passwords.
- Keep other alert rules running on time while one rule is slow. An evaluation that takes longer than 30 seconds now fails and follows the rule's error state.
- Apply the `KeepLast`, `Alerting`, and `Ok` no-data settings to a rule's existing alerts, instead of resolving them.
- Report no data, instead of an error, for alert SQL over empty results.
- Reset an alert rule's state when it is paused, so that it waits for its full pending period afterwards.
- Reduce series of any length to a minimum or maximum, and keep an empty last value in strict mode.
- Keep labels and annotations when a dashboard is saved through `/api/dashboards/db`.
- Reject a patch that names an outdated `resourceVersion`.
- Include deletions when a watch resumes from an earlier resource version.
- Accept `null` for optional fields in folder and dashboard requests, and `parentUID` when moving a folder.
- Leave the other content of a Provisioning repository alone when a write fails or several arrive together.
- Keep the data source of ad hoc variables when converting classic dashboards.
- Answer invalid requests with a 4xx status instead of 500.
- Search and list large numbers of dashboards with far fewer queries.

## 0.1.0 (2026-12-23)

- Publish the initial TypeScript Grafana-compatible server and alerting resources.
- Expand MySQL-style alert SQL support, including nested `JSON_TABLE` paths and sibling columns.
- Add tests for JSON table expansion, SQL functions, column aliases, and nested paths.
