import Database from "better-sqlite3";
import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { HealthDatabase } from "./database.js";

const MAX_CACHED_STATEMENTS = 500;

export class SqliteDatabase implements HealthDatabase {
  private readonly connection: Database.Database;
  private readonly statements = new Map<string, Database.Statement<unknown[]>>();

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(resolve(path)), { recursive: true });
      if (statSync(path, { throwIfNoEntry: false })?.size === 0) {
        throw new Error(`SQLite database "${path}" is empty. Restore a backup or choose a new path.`);
      }
    }

    this.connection = new Database(path, { timeout: 5_000 });
    this.connection.pragma("busy_timeout = 5000");
    this.connection.pragma("foreign_keys = ON");

    if (path !== ":memory:") {
      this.connection.pragma("journal_mode = WAL");
    }
  }

  ping(): void {
    this.connection.prepare("SELECT 1").get();
  }

  exec(sql: string): void {
    this.connection.exec(sql);
  }

  run(sql: string, ...parameters: unknown[]): Database.RunResult {
    return this.prepare(sql).run(...parameters);
  }

  get<Row>(sql: string, ...parameters: unknown[]): Row | undefined {
    return this.prepare(sql).get(...parameters) as Row | undefined;
  }

  all<Row>(sql: string, ...parameters: unknown[]): Row[] {
    return this.prepare(sql).all(...parameters) as Row[];
  }

  transaction<Result>(callback: () => Result): Result {
    return this.connection.transaction(callback)();
  }

  /** Reuses compiled statements, since most requests repeat the same few queries. */
  private prepare(sql: string): Database.Statement<unknown[]> {
    const cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    const statement = this.connection.prepare<unknown[]>(sql);
    this.statements.set(sql, statement);
    if (this.statements.size > MAX_CACHED_STATEMENTS) {
      this.statements.delete(this.statements.keys().next().value!);
    }
    return statement;
  }

  /** Calls `close()` at the end of a `using` scope. */
  [Symbol.dispose](): void {
    this.close();
  }

  close(): void {
    this.statements.clear();
    if (this.connection.open) {
      this.connection.close();
    }
  }
}
