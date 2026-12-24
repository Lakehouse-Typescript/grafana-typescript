import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";

import { runInSqlProcess } from "../src/resources/alerting-sql-process.js";

const resourceLimits = { maxOldGenerationSizeMb: 128 };
const reply = (expression: string) => ({
  source: `require("node:worker_threads").parentPort.postMessage(${expression})`,
  resourceLimits,
  workerData: undefined,
});
// Loops inside SQLite: unlike a loop in JavaScript, terminating the worker does not end it.
const never = {
  source: `import(${JSON.stringify(import.meta.resolve("better-sqlite3"))}).then(({ default: Database }) => new Database(":memory:")
    .prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n").get())`,
  resourceLimits,
  workerData: undefined,
};
const unaborted = () => new AbortController().signal;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return process.platform !== "linux" || !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function assertStops(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200 && isRunning(pid); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(isRunning(pid), false, `process ${pid} is still running`);
}

test("SQL processes are reused, and killed when a query times out or is aborted", async () => {
  const first = await runInSqlProcess<number>(reply("process.pid"), 0, unaborted());
  assert.notEqual(first, process.pid);
  assert.equal(await runInSqlProcess<number>(reply("process.pid"), 0, unaborted()), first);

  await assert.rejects(runInSqlProcess(never, 400, unaborted()), /exceeded its 400 ms execution timeout/);
  await assertStops(first);

  const second = await runInSqlProcess<number>(reply("process.pid"), 0, unaborted());
  const controller = new AbortController();
  const aborted = runInSqlProcess(never, 0, controller.signal);
  setTimeout(() => controller.abort(new Error("rule was stopped")), 300);
  await assert.rejects(aborted, /rule was stopped/);
  await assertStops(second);
});

test("SQL processes keep their memory limit and do not see the server's environment", async (context) => {
  process.env.GF_TEST_SECRET = "do-not-share";
  context.after(() => { delete process.env.GF_TEST_SECRET; });
  // The next process has to start while the secret is set, so end the idle one.
  const idle = await runInSqlProcess<number>(reply("process.pid"), 0, unaborted());
  process.kill(idle, "SIGKILL");
  await assertStops(idle);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const names = await runInSqlProcess<string[]>(reply("Object.keys(process.env)"), 0, unaborted());
  assert.equal(names.includes("GF_TEST_SECRET"), false);
  assert.equal(names.includes("HOME"), false);
  await assert.rejects(
    runInSqlProcess({ ...never, source: "const kept = []; while (true) kept.push(new Array(1000).fill(1));", resourceLimits: { maxOldGenerationSizeMb: 16 } }, 10_000, unaborted()),
    /memory limit/,
  );
});

test("a SQL process that V8 aborts reports its memory limit", async () => {
  await assert.rejects(
    runInSqlProcess({ ...never, source: 'process.kill(process.pid, "SIGABRT");' }, 10_000, unaborted()),
    /memory limit/,
  );
});

test("a running SQL query neither keeps the server alive nor outlives it", async () => {
  const runaway = async (ending: string) => {
    const script = `
      const { runInSqlProcess } = await import(${JSON.stringify(new URL("../src/resources/alerting-sql-process.ts", import.meta.url).href)});
      const signal = new AbortController().signal;
      console.log(await runInSqlProcess(${JSON.stringify(reply("process.pid"))}, 0, signal));
      void runInSqlProcess(${JSON.stringify(never)}, 0, signal);
      setTimeout(() => ${ending}, 400);
    `;
    const server = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "inherit"], timeout: 15_000 });
    let output = "";
    server.stdout.on("data", (chunk) => { output += String(chunk); });
    const [code, signal] = await once(server, "close") as [number | null, NodeJS.Signals | null];
    await assertStops(Number(output));
    return code ?? signal;
  };
  assert.deepEqual(await Promise.all([runaway("process.exit(0)"), runaway("process.kill(process.pid, 'SIGKILL')")]), [0, "SIGKILL"]);
});
