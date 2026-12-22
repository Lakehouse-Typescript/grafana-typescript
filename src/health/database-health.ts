import { performance } from "node:perf_hooks";

import type { HealthDatabase } from "../database/database.js";

export class DatabaseHealth {
  private cachedResult: { healthy: boolean; checkedAt: number } | undefined;
  private pendingCheck: Promise<boolean> | undefined;

  constructor(
    private readonly database: HealthDatabase,
    private readonly cacheMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    if (!Number.isFinite(cacheMs) || cacheMs < 0) {
      throw new RangeError("Database health cache duration must be a non-negative number");
    }
  }

  async isHealthy(): Promise<boolean> {
    const currentTime = this.now();
    if (
      this.cachedResult &&
      currentTime >= this.cachedResult.checkedAt &&
      currentTime - this.cachedResult.checkedAt < this.cacheMs
    ) {
      return this.cachedResult.healthy;
    }

    if (this.pendingCheck) {
      return this.pendingCheck;
    }

    this.pendingCheck = this.checkDatabase();
    try {
      return await this.pendingCheck;
    } finally {
      this.pendingCheck = undefined;
    }
  }

  private async checkDatabase(): Promise<boolean> {
    let healthy = false;
    try {
      await this.database.ping();
      healthy = true;
    } catch {
      healthy = false;
    }

    this.cachedResult = { healthy, checkedAt: this.now() };
    return healthy;
  }
}
