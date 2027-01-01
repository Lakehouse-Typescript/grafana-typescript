import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";
import { startGrafanaServer } from "../src/server.js";

test("closes SQLite and preserves the startup error when store initialization fails", async () => {
  const originalClose = SqliteDatabase.prototype.close;
  let closeCalls = 0;
  SqliteDatabase.prototype.close = function closeForStartupTest() {
    closeCalls += 1;
    originalClose.call(this);
  };

  try {
    await assert.rejects(startGrafanaServer({
      server: { host: "127.0.0.1", port: 0 },
      database: { path: ":memory:" },
      build: { version: "13.4.0-pre", commit: "startup-test" },
      anonymous: { hideVersion: false },
      security: {
        disableInitialAdminCreation: false,
        allowOrganizationCreation: true,
        adminUser: "admin",
        adminPassword: "admin",
        adminEmail: "admin@localhost",
        encryptionKey: "too-short",
      },
      auth: {
        basicAuthEnabled: true,
        loginCookieName: "grafana_session",
        secureCookie: false,
        sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
        sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
      },
      healthCacheMs: 5_000,
    }), /GRAFANA_TYPESCRIPT_SECRET_KEY must contain at least 32 UTF-8 bytes/);
    assert.equal(closeCalls, 1);
  } finally {
    SqliteDatabase.prototype.close = originalClose;
  }
});

test("closes SQLite and preserves the listen error when the configured port is occupied", async () => {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address();
  assert.ok(address && typeof address === "object");

  const originalClose = SqliteDatabase.prototype.close;
  let closeCalls = 0;
  SqliteDatabase.prototype.close = function closeForListenFailureTest() {
    closeCalls += 1;
    originalClose.call(this);
  };

  try {
    await assert.rejects(startGrafanaServer({
      server: { host: "127.0.0.1", port: address.port },
      database: { path: ":memory:" },
      build: { version: "13.4.0-pre", commit: "startup-test" },
      anonymous: { hideVersion: false },
      security: {
        disableInitialAdminCreation: false,
        allowOrganizationCreation: true,
        adminUser: "admin",
        adminPassword: "admin",
        adminEmail: "admin@localhost",
      },
      auth: {
        basicAuthEnabled: true,
        loginCookieName: "grafana_session",
        secureCookie: false,
        sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
        sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
      },
      healthCacheMs: 5_000,
    }), (error: unknown) => error instanceof Error && error.message.includes("EADDRINUSE"));
    assert.ok(closeCalls >= 1);
  } finally {
    SqliteDatabase.prototype.close = originalClose;
    await new Promise<void>((resolve, reject) => {
      listener.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("closes the server cleanly after SIGTERM", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grafana-signal-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GRAFANA_TYPESCRIPT_HOST: "127.0.0.1",
      GRAFANA_TYPESCRIPT_PORT: "0",
      GRAFANA_TYPESCRIPT_DATABASE_PATH: join(directory, "grafana.db"),
      GRAFANA_TYPESCRIPT_DISABLE_INITIAL_ADMIN_CREATION: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  child.stderr.on("data", (chunk: string) => { output += chunk; });
  const exitPromise = once(child, "exit");

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Server did not report readiness in time. Output was ${output}`));
      }, 15_000);
      const onOutput = () => {
        if (output.includes("Grafana TypeScript listening on")) {
          clearTimeout(timeout);
          child.stdout.off("data", onOutput);
          resolve();
        }
      };
      child.stdout.on("data", onOutput);
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        reject(new Error(`Server exited before readiness with code ${code} and signal ${signal}. Output was ${output}`));
      });
    });

    child.kill("SIGTERM");
    child.kill("SIGINT");
    const [code, signal] = await exitPromise;
    assert.equal(code, 0, output);
    assert.equal(signal, null, output);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exitPromise;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("serves the health API over HTTP with persistent SQLite storage", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "grafana-"));
  const app = await startGrafanaServer({
    server: { host: "127.0.0.1", port: 0 },
    database: { path: join(directory, "grafana.db") },
    build: { version: "13.4.0-pre", commit: "server-test" },
    anonymous: { hideVersion: false },
    security: {
      disableInitialAdminCreation: false,
      allowOrganizationCreation: true,
      adminUser: "admin",
      adminPassword: "admin",
      adminEmail: "admin@localhost",
    },
    auth: {
      basicAuthEnabled: true,
      loginCookieName: "grafana_session",
      secureCookie: false,
      sessionMaximumLifetimeMs: 30 * 24 * 60 * 60 * 1_000,
      sessionMaximumInactiveMs: 7 * 24 * 60 * 60 * 1_000,
    },
    healthCacheMs: 5_000,
  });

  context.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const response = await fetch(`http://127.0.0.1:${address.port}/api/health`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    database: "ok",
    version: "13.4.0-pre",
    commit: "server-test",
  });

  const authorization = `Basic ${Buffer.from("admin:admin").toString("base64")}`;
  const folderResponse = await fetch(`http://127.0.0.1:${address.port}/apis/folder.grafana.app/v1/namespaces/default/folders`, {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
    },
    body: JSON.stringify({ metadata: { name: "http-check" }, spec: { title: "HTTP check" } }),
  });
  assert.equal(folderResponse.status, 201);
  assert.equal((await folderResponse.json() as { metadata: { name: string } }).metadata.name, "http-check");
});

test("describes itself on the command line without starting a server", async () => {
  const runCli = async (...args: string[]) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", ...args], {
      env: { ...process.env, GRAFANA_TYPESCRIPT_DATABASE_PATH: "/nonexistent/grafana.db" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const [code] = await once(child, "close");
    return { code, stdout, stderr };
  };
  const packageVersion = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;

  const [help, version, unknown] = await Promise.all([runCli("--help"), runCli("-v"), runCli("--prot", "80")]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^Usage: grafana/);
  assert.deepEqual(version, { code: 0, stdout: `${packageVersion}\n`, stderr: "" });
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /--prot/);
});

test("reports request latency and datasource failures on an optional local port", async () => {
  const { loadConfig } = await import("../src/config.js");
  const config = loadConfig({ GRAFANA_TYPESCRIPT_DATABASE_PATH: ":memory:", GRAFANA_TYPESCRIPT_METRICS_PORT: "0" });
  const app = await startGrafanaServer({ ...config, server: { ...config.server, host: "127.0.0.1", port: 0 } });
  try {
    await app.inject({ method: "GET", url: "/api/health" });
    await app.inject({ method: "POST", url: "/api/ds/query", payload: {} });
    const text = await (await fetch("http://127.0.0.1:" + app.metricsPort + "/metrics")).text();
    assert.match(text, /grafana_http_request_duration_seconds_count 2\n/);
    assert.match(text, /grafana_datasource_request_failures_total 1\n/);
  } finally {
    await app.close();
  }
});
