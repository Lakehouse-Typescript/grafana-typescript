import { createHash, randomBytes } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";

interface PasswordResetCodeRow {
  user_id: number;
  expires_at: number;
  consumed_at: number | null;
}

export interface PasswordResetCode {
  code: string;
  userId: number;
  expiresAt: number;
}

function resetCodeHash(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export class PasswordResetStore {
  constructor(private readonly database: SqliteDatabase) {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_password_reset_code (
        code_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS grafana_password_reset_user_idx
        ON grafana_password_reset_code(user_id, expires_at);
    `);
  }

  create(userId: number, lifetimeMs: number, now = Date.now()): PasswordResetCode {
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0) {
      throw new RangeError("Password reset code lifetime must be a positive safe integer");
    }
    const code = randomBytes(24).toString("base64url");
    const expiresAt = now + lifetimeMs;
    this.database.transaction(() => {
      this.database.run("DELETE FROM grafana_password_reset_code WHERE expires_at <= ? OR consumed_at IS NOT NULL", now);
      this.database.run(
        `INSERT INTO grafana_password_reset_code (code_hash, user_id, created_at, expires_at)
          VALUES (?, ?, ?, ?)`,
        resetCodeHash(code),
        userId,
        now,
        expiresAt,
      );
    });
    return { code, userId, expiresAt };
  }

  getActive(code: string, now = Date.now()): PasswordResetCode | null {
    const row = this.database.get<PasswordResetCodeRow>(
      `SELECT user_id, expires_at, consumed_at
        FROM grafana_password_reset_code
        WHERE code_hash = ? AND expires_at > ? AND consumed_at IS NULL`,
      resetCodeHash(code),
      now,
    );
    return row ? { code, userId: row.user_id, expiresAt: row.expires_at } : null;
  }

  consume(code: string, now = Date.now()): boolean {
    return this.database.run(
      `UPDATE grafana_password_reset_code
        SET consumed_at = ?
        WHERE code_hash = ? AND expires_at > ? AND consumed_at IS NULL`,
      now,
      resetCodeHash(code),
      now,
    ).changes === 1;
  }

  delete(code: string): void {
    this.database.run("DELETE FROM grafana_password_reset_code WHERE code_hash = ?", resetCodeHash(code));
  }
}

export interface PasswordResetEmailProvider {
  sendPasswordReset(input: {
    email: string;
    login: string;
    code: string;
    resetUrl: string;
    expiresAt: number;
  }): Promise<void>;
}
