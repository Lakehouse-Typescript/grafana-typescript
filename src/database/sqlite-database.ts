import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { HealthDatabase } from "./database.js";

export class SqliteDatabase implements HealthDatabase {
  private readonly connection: Database.Database;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(resolve(path)), { recursive: true });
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
    const statement = this.connection.prepare(sql) as Database.Statement<unknown[]>;
    return statement.run(...parameters);
  }

  get<Row>(sql: string, ...parameters: unknown[]): Row | undefined {
    const statement = this.connection.prepare(sql) as Database.Statement<unknown[], Row>;
    return statement.get(...parameters);
  }

  all<Row>(sql: string, ...parameters: unknown[]): Row[] {
    const statement = this.connection.prepare(sql) as Database.Statement<unknown[], Row>;
    return statement.all(...parameters);
  }

  transaction<Result>(callback: () => Result): Result {
    return this.connection.transaction(callback)();
  }

  close(): void {
    if (this.connection.open) {
      this.connection.close();
    }
  }
}
