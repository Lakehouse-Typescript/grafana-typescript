import { createHash, randomBytes } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";

export type EmailUpdateAction = "email-update" | "login-update";

export interface EmailUpdateVerification {
  code: string;
  userId: number;
  email: string;
  action: EmailUpdateAction;
  expiresAt: number;
}

interface StoredEmailUpdateVerification {
  user_id: number;
  email: string;
  action: EmailUpdateAction;
  expires_at: number;
  email_sent_at: number | null;
  consumed_at: number | null;
}

function verificationCodeHash(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export class EmailUpdateVerificationStore {
  constructor(private readonly database: SqliteDatabase) {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_email_update_verification (
        code_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES grafana_user(id) ON DELETE CASCADE,
        email TEXT NOT NULL COLLATE NOCASE,
        action TEXT NOT NULL CHECK (action IN ('email-update', 'login-update')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        email_sent_at INTEGER,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS grafana_email_update_verification_user_idx
        ON grafana_email_update_verification(user_id, expires_at);
    `);
  }

  create(
    input: { userId: number; email: string; action: EmailUpdateAction },
    lifetimeMs: number,
    now = Date.now(),
  ): EmailUpdateVerification {
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 0) {
      throw new RangeError("Email verification lifetime must be a non-negative safe integer");
    }
    const code = randomBytes(15).toString("base64url");
    const expiresAt = now + lifetimeMs;
    this.database.transaction(() => {
      this.database.run(
        "DELETE FROM grafana_email_update_verification WHERE expires_at <= ? OR consumed_at IS NOT NULL",
        now,
      );
      this.database.run(
        "DELETE FROM grafana_email_update_verification WHERE user_id = ? AND consumed_at IS NULL",
        input.userId,
      );
      this.database.run(
        `INSERT INTO grafana_email_update_verification
          (code_hash, user_id, email, action, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
        verificationCodeHash(code),
        input.userId,
        input.email,
        input.action,
        now,
        expiresAt,
      );
    });
    return { code, ...input, expiresAt };
  }

  markEmailSent(code: string, lifetimeMs: number, now = Date.now()): boolean {
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 0) {
      throw new RangeError("Email verification lifetime must be a non-negative safe integer");
    }
    return this.database.run(
      `UPDATE grafana_email_update_verification
        SET email_sent_at = ?, expires_at = ?
        WHERE code_hash = ? AND consumed_at IS NULL`,
      now,
      now + lifetimeMs,
      verificationCodeHash(code),
    ).changes === 1;
  }

  getActive(code: string, now = Date.now()): EmailUpdateVerification | null {
    const row = this.database.get<StoredEmailUpdateVerification>(
      `SELECT user_id, email, action, expires_at, email_sent_at, consumed_at
        FROM grafana_email_update_verification
        WHERE code_hash = ? AND email_sent_at IS NOT NULL AND expires_at > ? AND consumed_at IS NULL`,
      verificationCodeHash(code),
      now,
    );
    return row
      ? { code, userId: row.user_id, email: row.email, action: row.action, expiresAt: row.expires_at }
      : null;
  }

  consume(code: string, now = Date.now()): boolean {
    return this.database.run(
      `UPDATE grafana_email_update_verification
        SET consumed_at = ?
        WHERE code_hash = ? AND email_sent_at IS NOT NULL AND expires_at > ? AND consumed_at IS NULL`,
      now,
      verificationCodeHash(code),
      now,
    ).changes === 1;
  }

  complete(code: string, apply: (verification: EmailUpdateVerification) => void, now = Date.now()): boolean {
    return this.database.transaction(() => {
      const verification = this.getActive(code, now);
      if (!verification) {
        return false;
      }
      apply(verification);
      return this.consume(code, now);
    });
  }

  delete(code: string): void {
    this.database.run(
      "DELETE FROM grafana_email_update_verification WHERE code_hash = ?",
      verificationCodeHash(code),
    );
  }
}

export interface UserEmailVerificationProvider {
  sendEmailVerification(input: {
    email: string;
    login: string;
    action: EmailUpdateAction;
    code: string;
    verificationUrl: string;
    expiresAt: number;
  }): Promise<void>;
}
