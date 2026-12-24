import { createHmac, randomBytes } from "node:crypto";

import { comparePassword, hashPassword, passwordBacklog } from "./password-hasher.js";

/** Grafana blocks a login after this many failures within the window. */
export const MAX_FAILED_LOGIN_ATTEMPTS = 5;
export const FAILED_LOGIN_WINDOW_MS = 5 * 60 * 1_000;

const VERIFIED_CREDENTIAL_LIFETIME_MS = 5 * 60 * 1_000;
const MAX_VERIFIED_CREDENTIALS = 1_000;
const MAX_TRACKED_LOGINS = 10_000;
const MAX_BACKLOG_FOR_UNKNOWN_LOGINS = 8;

// A valid hash that no account uses. Checking it makes an unknown login take as long as a wrong password.
const UNKNOWN_LOGIN_HASH = "$2b$12$C6UzMDM.H6dfI/f/IKcEeO7ZBpGk3l6uYcJ5QF3JYtX3ZbB1U1k5K";

export interface VerifyCredentialsOptions {
  bruteForceProtection?: boolean;
  now?: number;
}

/**
 * Checks passwords against their stored hashes.
 *
 * API clients using Basic Auth send the same credentials with every request, so successful checks are
 * remembered for a few minutes. Entries are HMAC digests made with a key that exists only in this
 * process, and they include the stored hash, so changing a password invalidates them at once.
 */
export class CredentialVerifier {
  private readonly digestKey = randomBytes(32);
  private readonly verified = new Map<string, number>();
  private readonly failures = new Map<string, number[]>();
  private readonly pending = new Map<string, Map<string, Promise<boolean>>>();

  async hash(password: string): Promise<string> {
    const passwordHash = await hashPassword(password);
    this.rememberVerified(this.digest(password, passwordHash), Date.now());
    return passwordHash;
  }

  /** Checks a password without counting failures, for callers that have already authenticated the user. */
  async matches(password: string, passwordHash: string): Promise<boolean> {
    const digest = this.digest(password, passwordHash);
    if (this.isVerified(digest, Date.now())) {
      return true;
    }
    const matches = await comparePassword(password, passwordHash);
    if (matches) {
      this.rememberVerified(digest, Date.now());
    }
    return matches;
  }

  /** Checks a login attempt. Pass `null` as the hash when the login has no usable account. */
  async verify(
    login: string,
    password: string,
    passwordHash: string | null,
    options: VerifyCredentialsOptions = {},
  ): Promise<boolean> {
    const account = login.trim().toLowerCase();
    const now = options.now ?? Date.now();
    const limitAttempts = options.bruteForceProtection ?? true;
    const failures = limitAttempts ? this.recentFailures(account, now) : 0;
    if (failures >= MAX_FAILED_LOGIN_ATTEMPTS) {
      return false;
    }

    const digest = this.digest(password, passwordHash ?? "");
    if (passwordHash !== null && this.isVerified(digest, now)) {
      this.failures.delete(account);
      return true;
    }

    // Requests that arrive together with the same credentials share one check.
    const checks = this.pending.get(account) ?? new Map<string, Promise<boolean>>();
    const running = checks.get(digest);
    if (running) {
      return running;
    }
    // Guesses still being checked count too, so sending them in parallel does not avoid the limit.
    if (limitAttempts && failures + checks.size >= MAX_FAILED_LOGIN_ATTEMPTS) {
      return false;
    }

    const check = this.check(password, passwordHash);
    checks.set(digest, check);
    this.pending.set(account, checks);
    try {
      const matches = await check;
      if (matches) {
        this.failures.delete(account);
        this.rememberVerified(digest, now);
      } else if (limitAttempts) {
        this.recordFailure(account, now);
      }
      return matches;
    } finally {
      checks.delete(digest);
      if (checks.size === 0) {
        this.pending.delete(account);
      }
    }
  }

  clearFailures(login: string): void {
    this.failures.delete(login.trim().toLowerCase());
  }

  private async check(password: string, passwordHash: string | null): Promise<boolean> {
    if (passwordHash !== null) {
      return comparePassword(password, passwordHash);
    }
    // Made-up logins must not be able to queue enough work to delay real ones.
    if (passwordBacklog() < MAX_BACKLOG_FOR_UNKNOWN_LOGINS) {
      await comparePassword(password, UNKNOWN_LOGIN_HASH);
    }
    return false;
  }

  private digest(password: string, passwordHash: string): string {
    return createHmac("sha256", this.digestKey).update(passwordHash).update("\0").update(password).digest("base64");
  }

  private isVerified(digest: string, now: number): boolean {
    const expiresAt = this.verified.get(digest);
    if (expiresAt === undefined) {
      return false;
    }
    if (expiresAt <= now) {
      this.verified.delete(digest);
      return false;
    }
    return true;
  }

  private rememberVerified(digest: string, now: number): void {
    this.verified.delete(digest);
    this.verified.set(digest, now + VERIFIED_CREDENTIAL_LIFETIME_MS);
    dropOldest(this.verified, MAX_VERIFIED_CREDENTIALS);
  }

  private recentFailures(account: string, now: number): number {
    const recent = (this.failures.get(account) ?? []).filter((failedAt) => now - failedAt < FAILED_LOGIN_WINDOW_MS);
    if (recent.length === 0) {
      this.failures.delete(account);
    } else {
      this.failures.set(account, recent);
    }
    return recent.length;
  }

  private recordFailure(account: string, now: number): void {
    const failures = [...this.failures.get(account) ?? [], now].slice(-MAX_FAILED_LOGIN_ATTEMPTS);
    this.failures.delete(account);
    this.failures.set(account, failures);
    dropOldest(this.failures, MAX_TRACKED_LOGINS);
  }
}

function dropOldest(entries: Map<string, unknown>, maximumSize: number): void {
  for (const key of entries.keys()) {
    if (entries.size <= maximumSize) {
      return;
    }
    entries.delete(key);
  }
}
