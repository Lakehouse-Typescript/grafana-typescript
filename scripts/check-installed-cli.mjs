import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const cwd = await mkdtemp(join(tmpdir(), "grafana-install-"));
try {
  const archive = execFileSync("npm", ["pack", "--silent", "--pack-destination", cwd], { encoding: "utf8" }).trim();
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "./" + archive], { cwd });
  await run("./node_modules/.bin/grafana-typescript", [], true);
  await run("npx", ["--offline", "grafana-typescript"], false);
} finally {
  await rm(cwd, { recursive: true, force: true });
}

async function run(command, args, create) {
  const child = spawn(command, args, {
    cwd, detached: true, stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, GRAFANA_TYPESCRIPT_HOST: "127.0.0.1", GRAFANA_TYPESCRIPT_PORT: "0", GRAFANA_TYPESCRIPT_DATABASE_PATH: join(cwd, "test.db") },
  });
  const exit = once(child, "exit");
  const timeout = setTimeout(() => process.kill(-child.pid, "SIGKILL"), 30000);
  try {
    let url;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith("Grafana TypeScript listening on ")) {
        url = line.split(" ").at(-1);
        break;
      }
    }
    assert.ok(url, "CLI exited before listening");
    assert.equal((await fetch(url + "/api/health")).status, 200);
    const headers = { authorization: "Basic " + Buffer.from("admin:admin").toString("base64"), "content-type": "application/json" };
    if (create) {
      const response = await fetch(url + "/api/dashboards/db", {
        method: "POST", headers, body: JSON.stringify({ dashboard: { uid: "restart", title: "Restart" } }),
      });
      assert.ok(response.ok, await response.text());
    }
    const saved = await fetch(url + "/api/dashboards/uid/restart", { headers });
    assert.equal((await saved.json()).dashboard.title, "Restart");
  } finally {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGTERM");
    const [code, signal] = await exit;
    clearTimeout(timeout);
    if (create) assert.deepEqual([code, signal], [0, null]);
  }
}
