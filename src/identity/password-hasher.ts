import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

export const DEFAULT_PASSWORD_HASH_ROUNDS = 12;
let passwordHashRounds = DEFAULT_PASSWORD_HASH_ROUNDS;

/** Lowers the cost of new hashes for this process. Only the test suite uses it, which hashes hundreds of passwords. */
export function setPasswordHashRounds(rounds: number): void {
  passwordHashRounds = rounds;
}

type PasswordJob =
  | { operation: "hash"; password: string; rounds: number }
  | { operation: "compare"; password: string; passwordHash: string };

interface PasswordJobReply {
  id: number;
  result?: string | boolean;
  error?: string;
}

interface PendingJob {
  resolve(result: string | boolean): void;
  reject(error: Error): void;
}

const workerSource = `
  const { parentPort, workerData } = require("node:worker_threads");
  const { hashSync, compareSync } = require(workerData.bcryptPath);
  parentPort.on("message", ({ id, job }) => {
    try {
      const result = job.operation === "hash"
        ? hashSync(job.password, job.rounds)
        : compareSync(job.password, job.passwordHash);
      parentPort.postMessage({ id, result });
    } catch (error) {
      parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
  });
`;

/**
 * Runs bcrypt on a worker thread. One hash takes hundreds of milliseconds of CPU, which would
 * otherwise stall every other request the server is handling.
 */
class PasswordWorker {
  private worker: Worker | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingJob>();

  get backlog(): number {
    return this.pending.size;
  }

  run(job: PasswordJob): Promise<string | boolean> {
    const worker = this.worker ?? this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.ref();
      worker.postMessage({ id, job });
    });
  }

  private start(): Worker {
    const worker = new Worker(workerSource, {
      eval: true,
      execArgv: [],
      workerData: { bcryptPath: createRequire(import.meta.url).resolve("bcryptjs") },
    });
    worker.on("message", ({ id, result, error }: PasswordJobReply) => {
      const job = this.pending.get(id);
      this.pending.delete(id);
      if (this.pending.size === 0) {
        // An idle worker must not keep the process alive.
        worker.unref();
      }
      if (result === undefined) {
        job?.reject(new Error(error ?? "The password worker returned no result"));
      } else {
        job?.resolve(result);
      }
    });
    worker.on("error", (error) => this.fail(worker, error instanceof Error ? error : new Error(String(error))));
    worker.on("exit", (code) => this.fail(worker, new Error(`The password worker exited with code ${code}`)));
    this.worker = worker;
    return worker;
  }

  private fail(worker: Worker, error: Error): void {
    if (this.worker !== worker) {
      return;
    }
    this.worker = undefined;
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const job of jobs) {
      job.reject(error);
    }
  }
}

const passwordWorker = new PasswordWorker();

export async function hashPassword(password: string): Promise<string> {
  return await passwordWorker.run({ operation: "hash", password, rounds: passwordHashRounds }) as string;
}

export async function comparePassword(password: string, passwordHash: string): Promise<boolean> {
  return await passwordWorker.run({ operation: "compare", password, passwordHash }) as boolean;
}

/** Password checks that have been requested and are not finished yet. */
export function passwordBacklog(): number {
  return passwordWorker.backlog;
}
