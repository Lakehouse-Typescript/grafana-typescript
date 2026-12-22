import { createHash, randomBytes } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";

interface SignupVerificationRow {
  code_hash: string;
  email: string;
  expires_at: number;
  consumed_at: number | null;
}

export interface SignupVerification {
  code: string;
  email: string;
  expiresAt: number;
}

function codeHash(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export class SignupVerificationStore {
  constructor(private readonly database: SqliteDatabase) {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS grafana_signup_verification (
        code_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL COLLATE NOCASE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS grafana_signup_verification_email_idx
        ON grafana_signup_verification(email, expires_at);
    `);
  }

  create(email: string, lifetimeMs: number, now = Date.now()): SignupVerification {
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 0) {
      throw new RangeError("Signup verification lifetime must be a non-negative safe integer");
    }
    const code = randomBytes(24).toString("base64url");
    const expiresAt = now + lifetimeMs;
    this.database.transaction(() => {
      this.database.run("DELETE FROM grafana_signup_verification WHERE expires_at <= ? OR consumed_at IS NOT NULL", now);
      this.database.run(
        `INSERT INTO grafana_signup_verification (code_hash, email, created_at, expires_at)
          VALUES (?, ?, ?, ?)`,
        codeHash(code),
        email,
        now,
        expiresAt,
      );
    });
    return { code, email, expiresAt };
  }

  getActive(code: string, email: string, now = Date.now()): SignupVerification | null {
    const row = this.database.get<SignupVerificationRow>(
      `SELECT code_hash, email, expires_at, consumed_at
        FROM grafana_signup_verification
        WHERE code_hash = ? AND email = ? COLLATE NOCASE AND expires_at > ? AND consumed_at IS NULL`,
      codeHash(code),
      email,
      now,
    );
    return row ? { code, email: row.email, expiresAt: row.expires_at } : null;
  }

  consume(code: string, email: string, now = Date.now()): boolean {
    return this.database.run(
      `UPDATE grafana_signup_verification
        SET consumed_at = ?
        WHERE code_hash = ? AND email = ? COLLATE NOCASE AND expires_at > ? AND consumed_at IS NULL`,
      now,
      codeHash(code),
      email,
      now,
    ).changes === 1;
  }

  delete(code: string): void {
    this.database.run("DELETE FROM grafana_signup_verification WHERE code_hash = ?", codeHash(code));
  }
}

export interface SignupEmailProvider {
  sendSignupVerification(input: {
    email: string;
    code: string;
    verificationUrl: string;
    expiresAt: number;
  }): Promise<void>;
}
