import { spawn, type ChildProcess } from "node:child_process";
import type { ResourceLimits } from "node:worker_threads";

export interface SqlProcessTask {
  source: string;
  resourceLimits: ResourceLimits;
  workerData: unknown;
}

type SqlProcessReply = { result: unknown } | { error: string };

const idleProcessLifetimeMs = 5 * 60_000;

// V8 usually ends only the worker that runs out of memory, but sometimes it aborts the process. Windows reports that as a code.
const abortExitCode = 134;

// What Node and the SQLite addon may need to start. The rest of the environment can hold secrets, which no query needs.
const inheritedEnvironmentVariables = ["DYLD_LIBRARY_PATH", "LD_LIBRARY_PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "TZ"];

// SQLite cannot be interrupted from JavaScript, not even by Worker.terminate(), so a query must run where it can be killed.
// It runs in a worker of that process, because the main thread has to stay free to notice that the server is gone.
const processSource = `
const { Worker } = require("node:worker_threads");
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
process.on("message", ({ source, resourceLimits, workerData }) => {
  const worker = new Worker(source, { eval: true, resourceLimits, workerData });
  let replied = false;
  const reply = (message) => {
    if (replied) return;
    replied = true;
    void worker.terminate();
    process.send(message);
  };
  worker.on("message", (result) => reply({ result }));
  worker.on("error", (error) => reply({ error: error instanceof Error ? error.message : String(error) }));
  worker.on("exit", (code) => reply({ error: "SQL expression worker exited with code " + code }));
});
`;

let idleProcess: { child: ChildProcess; expiry: NodeJS.Timeout } | undefined;

function startProcess(): ChildProcess {
  const child = spawn(process.execPath, ["--eval", processSource], {
    env: Object.fromEntries(inheritedEnvironmentVariables.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  // A write to a process that was just killed reports its error here, after the task has ended.
  child.on("error", () => undefined);
  child.once("exit", () => {
    if (idleProcess?.child === child) {
      clearTimeout(idleProcess.expiry);
      idleProcess = undefined;
    }
  });
  return child;
}

/** Starting Node costs about as much as a query, so one process is kept for the next one. */
function takeProcess(): ChildProcess {
  const idle = idleProcess;
  idleProcess = undefined;
  if (!idle) {
    return startProcess();
  }
  clearTimeout(idle.expiry);
  if (!idle.child.connected) {
    idle.child.kill("SIGKILL");
    return startProcess();
  }
  idle.child.ref();
  idle.child.channel?.ref();
  return idle.child;
}

function releaseProcess(child: ChildProcess): void {
  if (idleProcess || !child.connected) {
    child.kill("SIGKILL");
    return;
  }
  child.unref();
  child.channel?.unref();
  const expiry = setTimeout(() => {
    idleProcess = undefined;
    child.kill("SIGKILL");
  }, idleProcessLifetimeMs);
  expiry.unref();
  idleProcess = { child, expiry };
}

/** Runs a worker script in a separate process and resolves with the first message it posts. A timeout of 0 means no timeout. */
export async function runInSqlProcess<Result>(task: SqlProcessTask, timeoutMs: number, signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted();
  const child = takeProcess();
  return await new Promise<Result>((resolve, reject) => {
    let finished = false;
    let timeout: NodeJS.Timeout | undefined;
    const finish = (settle: () => void, reusable = false): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("exit", onExit);
      if (reusable) releaseProcess(child);
      else child.kill("SIGKILL");
      settle();
    };
    const onAbort = (): void => finish(() => reject(signal.reason instanceof Error ? signal.reason : new Error("SQL expression evaluation was aborted")));
    const onError = (error: Error): void => finish(() => reject(error));
    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null): void =>
      finish(() => reject(new Error(exitSignal === "SIGABRT" || code === abortExitCode
        ? "SQL expression process stopped after reaching its memory limit"
        : `SQL expression process exited with ${exitSignal ?? `code ${code}`}`)));
    const onMessage = (message: unknown): void => {
      const reply = message as SqlProcessReply;
      if ("error" in reply) finish(() => reject(new Error(reply.error)));
      else finish(() => resolve(reply.result as Result), true);
    };
    if (timeoutMs > 0) {
      timeout = setTimeout(() => finish(() => reject(new TypeError(`SQL expression exceeded its ${timeoutMs} ms execution timeout`))), timeoutMs);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("message", onMessage);
    child.on("error", onError);
    child.on("exit", onExit);
    child.send(task as never, (error) => {
      if (error) onError(error);
    });
  });
}
