import { createHash } from "node:crypto";

import type { SqliteDatabase } from "../database/sqlite-database.js";
import type { UserStore } from "../identity/user-store.js";
import { alertRuleDefinition, validateAlertingStatus } from "./alerting.js";
import type { AlertInstanceEvaluation, AlertInstanceSnapshot, AlertRuleEvaluationSettings } from "./alerting-evaluator.js";
import { transitionAlertInstance } from "./alerting-evaluator.js";
import { ResourceStoreError, type ApiResource, type ResourceStore } from "./resource-store.js";

const defaultMissingSeriesEvaluationsToResolve = 2;
const defaultWorkerIntervalMs = 1_000;
const defaultEvaluationTimeoutMs = 30_000;
const defaultShutdownTimeoutMs = 5_000;
const maximumConcurrentRuleEvaluations = 8;

export interface AlertRuleEvaluationContext {
  namespace: string;
  rule: ApiResource;
  scheduledAt: string;
  previousInstances: AlertInstanceSnapshot[];
  signal: AbortSignal;
}

export interface AlertRuleEvaluationResult {
  instances: AlertInstanceEvaluation[];
  warnings?: string[];
}

export interface AlertRuleEvaluationProvider {
  evaluate(context: AlertRuleEvaluationContext): Promise<AlertRuleEvaluationResult> | AlertRuleEvaluationResult;
}

interface StoredInstanceRow {
  labels_key: string;
  snapshot_json: string;
}

export class AlertRuleEvaluationStateStore {
  private readonly memory = new Map<string, Map<string, AlertInstanceSnapshot>>();

  constructor(private readonly database?: SqliteDatabase) {
    database?.exec(`
      CREATE TABLE IF NOT EXISTS grafana_alert_rule_evaluation_instance (
        namespace TEXT NOT NULL,
        rule_uid TEXT NOT NULL,
        labels_key TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        PRIMARY KEY (namespace, rule_uid, labels_key)
      );
      CREATE INDEX IF NOT EXISTS grafana_alert_rule_evaluation_rule_idx
        ON grafana_alert_rule_evaluation_instance(namespace, rule_uid);
    `);
  }

  list(namespace: string, ruleUid: string): AlertInstanceSnapshot[] {
    if (!this.database) {
      return [...(this.memory.get(this.ruleKey(namespace, ruleUid))?.values() ?? [])];
    }
    return this.database.all<StoredInstanceRow>(
      "SELECT labels_key, snapshot_json FROM grafana_alert_rule_evaluation_instance WHERE namespace = ? AND rule_uid = ? ORDER BY labels_key",
      namespace,
      ruleUid,
    ).map(({ snapshot_json }) => JSON.parse(snapshot_json) as AlertInstanceSnapshot);
  }

  listRules(): Array<{ namespace: string; ruleUid: string }> {
    if (this.database) {
      return this.database.all<{ namespace: string; rule_uid: string }>(
        "SELECT DISTINCT namespace, rule_uid FROM grafana_alert_rule_evaluation_instance ORDER BY namespace, rule_uid",
      ).map(({ namespace, rule_uid }) => ({ namespace, ruleUid: rule_uid }));
    }
    return [...this.memory.keys()].map((key) => {
      const separator = key.indexOf("\u0000");
      return { namespace: key.slice(0, separator), ruleUid: key.slice(separator + 1) };
    });
  }

  replace(namespace: string, ruleUid: string, instances: readonly AlertInstanceSnapshot[]): void {
    const unique = new Map<string, AlertInstanceSnapshot>();
    for (const instance of instances) {
      unique.set(alertInstanceKey(instance.labels), instance);
    }
    if (!this.database) {
      this.memory.set(this.ruleKey(namespace, ruleUid), unique);
      return;
    }
    this.database.transaction(() => {
      this.database!.run(
        "DELETE FROM grafana_alert_rule_evaluation_instance WHERE namespace = ? AND rule_uid = ?",
        namespace,
        ruleUid,
      );
      for (const [labelsKey, instance] of unique) {
        this.database!.run(
          "INSERT INTO grafana_alert_rule_evaluation_instance (namespace, rule_uid, labels_key, snapshot_json) VALUES (?, ?, ?, ?)",
          namespace,
          ruleUid,
          labelsKey,
          JSON.stringify(instance),
        );
      }
    });
  }

  clear(namespace: string, ruleUid: string): void {
    if (this.database) {
      this.database.run(
        "DELETE FROM grafana_alert_rule_evaluation_instance WHERE namespace = ? AND rule_uid = ?",
        namespace,
        ruleUid,
      );
      return;
    }
    this.memory.delete(this.ruleKey(namespace, ruleUid));
  }

  private ruleKey(namespace: string, ruleUid: string): string {
    return `${namespace}\u0000${ruleUid}`;
  }
}

export interface AlertRuleEvaluatorOptions {
  store: ResourceStore;
  users: UserStore;
  provider: AlertRuleEvaluationProvider;
  stateStore?: AlertRuleEvaluationStateStore;
  intervalMs?: number;
  /** How long one rule evaluation may take before it fails; it then follows the rule's execution error state. */
  evaluationTimeoutMs?: number;
  /** How long `stop` waits for provider calls that do not react to their abort signal. */
  shutdownTimeoutMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

interface ScheduledRule {
  namespace: string;
  uid: string;
  generation: number;
  intervalMs: number;
  nextEvaluationAt: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function durationMilliseconds(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^(?:0|(?:\d+ms)?(?:\d+y)?(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)$/.test(value)) {
    return undefined;
  }
  const units: Record<string, number> = {
    ms: 1,
    y: 365 * 24 * 60 * 60 * 1_000,
    w: 7 * 24 * 60 * 60 * 1_000,
    d: 24 * 60 * 60 * 1_000,
    h: 60 * 60 * 1_000,
    m: 60 * 1_000,
    s: 1_000,
  };
  let total = 0;
  for (const match of value.matchAll(/(\d+)(ms|y|w|d|h|m|s)/g)) {
    total += Number(match[1]) * (units[match[2]!] ?? 0);
  }
  return Number.isSafeInteger(total) ? total : undefined;
}

function alertInstanceKey(labels: Record<string, string>): string {
  const normalized = Object.fromEntries(Object.entries(labels).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function ruleSettings(rule: ApiResource): AlertRuleEvaluationSettings {
  return {
    ...(typeof rule.spec.for === "string" ? { for: rule.spec.for } : {}),
    ...(typeof rule.spec.keepFiringFor === "string" ? { keepFiringFor: rule.spec.keepFiringFor } : {}),
    ...(rule.spec.noDataState === "NoData" || rule.spec.noDataState === "Ok" || rule.spec.noDataState === "Alerting" || rule.spec.noDataState === "KeepLast"
      ? { noDataState: rule.spec.noDataState }
      : {}),
    ...(rule.spec.execErrState === "Error" || rule.spec.execErrState === "Ok" || rule.spec.execErrState === "Alerting" || rule.spec.execErrState === "KeepLast"
      ? { execErrState: rule.spec.execErrState }
      : {}),
  };
}

function instanceEvaluation(value: unknown): AlertInstanceEvaluation {
  const instance = asRecord(value);
  const labels = asRecord(instance?.labels);
  if (!instance || !labels || !["Normal", "Alerting", "NoData", "Error"].includes(String(instance.state))) {
    throw new TypeError("An alert rule evaluation provider returned an invalid instance");
  }
  const labelEntries: Array<[string, string]> = [];
  for (const [name, labelValue] of Object.entries(labels)) {
    if (typeof labelValue !== "string") {
      throw new TypeError(`Alert instance label ${name} must be a string`);
    }
    labelEntries.push([name, labelValue]);
  }
  const normalizedLabels = Object.fromEntries(labelEntries);
  const valueEntries: Array<[string, number]> = [];
  if (instance.values !== undefined) {
    const rawValues = asRecord(instance.values);
    if (!rawValues) {
      throw new TypeError("Alert instance values must be an object");
    }
    for (const [name, number] of Object.entries(rawValues)) {
      if (typeof number !== "number" || !Number.isFinite(number)) {
        throw new TypeError(`Alert instance value ${name} must be finite`);
      }
      valueEntries.push([name, number]);
    }
  }
  const values = Object.fromEntries(valueEntries);
  if (instance.error !== undefined && typeof instance.error !== "string") {
    throw new TypeError("Alert instance error must be a string");
  }
  return {
    labels: normalizedLabels,
    state: instance.state as AlertInstanceEvaluation["state"],
    ...(Object.keys(values).length > 0 ? { values } : {}),
    ...(typeof instance.error === "string" ? { error: instance.error } : {}),
  };
}

/** Without any data there are no labels to match, so a policy other than NoData applies to every instance the rule has. */
function applyNoDataToPreviousInstances(
  evaluations: AlertInstanceEvaluation[],
  previousInstances: readonly AlertInstanceSnapshot[],
  settings: AlertRuleEvaluationSettings,
): AlertInstanceEvaluation[] {
  const [evaluation] = evaluations;
  if (
    evaluations.length !== 1 || evaluation?.state !== "NoData" || Object.keys(evaluation.labels).length > 0 ||
    previousInstances.length === 0 || (settings.noDataState ?? "NoData") === "NoData"
  ) {
    return evaluations;
  }
  return previousInstances.map(({ labels }) => ({ ...evaluation, labels }));
}

function applyMissingSeries(
  previous: AlertInstanceSnapshot,
  settings: AlertRuleEvaluationSettings,
  timestamp: number,
  missingSeriesEvaluationsToResolve: number,
): AlertInstanceSnapshot | undefined {
  if (previous.state === "Healthy") {
    return undefined;
  }
  const missingEvaluations = (previous.missingEvaluations ?? 0) + 1;
  const threshold = previous.state === "NoData" || previous.state === "Error" || previous.evaluationCause !== undefined
    ? 1
    : Math.max(1, missingSeriesEvaluationsToResolve);
  if (missingEvaluations < threshold) {
    return {
      ...previous,
      lastEvaluationTime: new Date(timestamp).toISOString(),
      missingEvaluations,
    };
  }
  const resolved = transitionAlertInstance(settings, previous, {
    labels: previous.labels,
    state: "Normal",
  }, timestamp);
  if (resolved.state === "Healthy") {
    return undefined;
  }
  return { ...resolved, missingEvaluations };
}

function statusForInstances(
  current: Record<string, unknown>,
  instances: readonly AlertInstanceSnapshot[],
  lastEvaluationTime: string,
  evaluationDuration: number,
  paused = false,
  execErrState: unknown = "Error",
): Record<string, unknown> {
  const totals = {
    error: instances.filter(({ state }) => state === "Error").length,
    firing: instances.filter(({ state }) => state === "Firing").length,
    healthy: instances.filter(({ state }) => state === "Healthy").length,
    nodata: instances.filter(({ state }) => state === "NoData").length,
    pending: instances.filter(({ state }) => state === "Pending").length,
    recovering: instances.filter(({ state }) => state === "Recovering").length,
  };
  const state = paused ? "Inactive"
    : totals.firing > 0 ? "Firing"
      : totals.recovering > 0 ? "Recovering"
        : totals.pending > 0 ? "Pending"
          : totals.healthy > 0 ? "Healthy" : "Inactive";
  const errorPolicyRetainsHealth = execErrState === "Error" || execErrState === "Alerting";
  const hasPolicyError = errorPolicyRetainsHealth && instances.some(({ evaluationCause }) => evaluationCause === "Error");
  const lastError = instances.find((instance) =>
    (instance.state === "Error" || (errorPolicyRetainsHealth && instance.evaluationCause === "Error")) &&
    typeof instance.lastError === "string" && instance.lastError
  )?.lastError;
  const hasExecutionError = totals.error > 0 || hasPolicyError;
  const hasNoData = totals.nodata > 0;
  const health = paused ? "Paused" : hasExecutionError ? "Error" : hasNoData ? "NoData" : "OK";
  const result: Record<string, unknown> = {
    ...current,
    evaluationDuration,
    health,
    lastEvaluationTime,
    state,
    stateReason: instances.some(({ stateReason }) => stateReason === "KeepLast") ? "KeepLast" : "Evaluated",
    totals,
  };
  if (typeof lastError === "string" && lastError) {
    result.lastError = lastError;
  } else {
    delete result.lastError;
  }
  return result;
}

function statusIsChanged(previous: Record<string, unknown>, next: Record<string, unknown>): boolean {
  return JSON.stringify(previous) !== JSON.stringify(next);
}

function rejectOnAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason as Error);
    if (signal.aborted) {
      abort();
    }
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function positiveMilliseconds(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new TypeError(`Alert rule evaluator ${name} must be a positive integer`);
  }
  return value;
}

function namespaceForOrganization(id: number): string {
  return id === 1 ? "default" : `org-${id}`;
}

export class AlertRuleEvaluator {
  private readonly schedules = new Map<string, ScheduledRule>();
  private readonly stateStore: AlertRuleEvaluationStateStore;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly evaluationTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  /** Rules that are waiting for a slot or being evaluated. */
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Provider calls that have not settled, including those the evaluator gave up on. */
  private readonly providerCalls = new Set<Promise<unknown>>();
  private readonly waitingForSlot: Array<() => void> = [];
  private usedSlots = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private controller: AbortController | undefined;

  constructor(private readonly options: AlertRuleEvaluatorOptions) {
    this.stateStore = options.stateStore ?? new AlertRuleEvaluationStateStore();
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? defaultWorkerIntervalMs;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 50) {
      throw new TypeError("Alert rule evaluator interval must be an integer of at least 50ms");
    }
    this.evaluationTimeoutMs = positiveMilliseconds(options.evaluationTimeoutMs ?? defaultEvaluationTimeoutMs, "evaluation timeout");
    this.shutdownTimeoutMs = positiveMilliseconds(options.shutdownTimeoutMs ?? defaultShutdownTimeoutMs, "shutdown timeout");
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.controller ??= new AbortController();
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref();
  }

  /** Calls `stop()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.stop();
  }

  /**
   * Aborts running evaluations at once; none of them writes state after this call.
   * The promise resolves when their provider calls have settled or the shutdown timeout has passed.
   */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.controller?.abort();
    this.controller = undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.inFlight.values(), ...this.providerCalls]),
      new Promise<void>((resolve) => { timeout = setTimeout(resolve, this.shutdownTimeoutMs); }),
    ]);
    clearTimeout(timeout);
  }

  /** Evaluates the rules that are due, except those still in flight, and resolves when the rules it started are done. */
  async runOnce(timestamp = this.now()): Promise<void> {
    this.controller ??= new AbortController();
    const { signal } = this.controller;
    try {
      const evaluations = this.takeDueRules(timestamp).map(({ namespace, rule }) => this.startEvaluation(namespace, rule, timestamp, signal));
      await Promise.all(evaluations);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private startEvaluation(namespace: string, rule: ApiResource, timestamp: number, signal: AbortSignal): Promise<void> {
    const key = this.scheduleKey(namespace, rule.metadata.uid);
    const evaluation = this.withEvaluationSlot(async () => {
      if (!signal.aborted) {
        await this.evaluateRule(namespace, rule, timestamp, signal);
      }
    }).catch((error: unknown) => this.options.onError?.(error)).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, evaluation);
    return evaluation;
  }

  private async withEvaluationSlot(run: () => Promise<void>): Promise<void> {
    if (this.usedSlots >= maximumConcurrentRuleEvaluations) {
      // The evaluation that finishes hands over its slot, so `usedSlots` does not change.
      await new Promise<void>((resolve) => this.waitingForSlot.push(resolve));
    } else {
      this.usedSlots += 1;
    }
    try {
      await run();
    } finally {
      const next = this.waitingForSlot.shift();
      if (next) {
        next();
      } else {
        this.usedSlots -= 1;
      }
    }
  }

  private takeDueRules(timestamp: number): Array<{ namespace: string; rule: ApiResource }> {
    const organizations = this.options.users.listOrganizations({ perPage: 1_000, page: 0 });
    const pageCount = Math.ceil(organizations.totalCount / 1_000);
    const namespaces: string[] = [];
    for (let page = 0; page < pageCount; page += 1) {
      namespaces.push(...this.options.users.listOrganizations({ perPage: 1_000, page }).organizations.map(({ id }) => namespaceForOrganization(id)));
    }

    const seenSchedules = new Set<string>();
    const dueRules: Array<{ namespace: string; rule: ApiResource }> = [];
    for (const namespace of namespaces) {
      const rules = this.options.store.list(alertRuleDefinition, namespace).items;
      for (const rule of rules) {
        const uid = rule.metadata.uid;
        const key = this.scheduleKey(namespace, uid);
        seenSchedules.add(key);
        const spec = rule.spec;
        if (spec.paused === true) {
          this.schedules.delete(key);
          if (this.stateStore.list(namespace, uid).length > 0) {
            this.stateStore.clear(namespace, uid);
          }
          this.writePausedStatus(namespace, rule, timestamp);
          continue;
        }
        const trigger = asRecord(spec.trigger);
        const intervalMs = durationMilliseconds(trigger?.interval);
        if (!intervalMs || intervalMs <= 0) {
          this.writeFailureStatus(namespace, rule, timestamp, "Alert rule has an invalid evaluation interval");
          continue;
        }
        const existing = this.schedules.get(key);
        if (existing && (existing.generation !== rule.metadata.generation || existing.intervalMs !== intervalMs)) {
          this.stateStore.clear(namespace, uid);
        }
        const schedule: ScheduledRule = existing && existing.generation === rule.metadata.generation && existing.intervalMs === intervalMs
          ? existing
          : { namespace, uid, generation: rule.metadata.generation, intervalMs, nextEvaluationAt: timestamp };
        this.schedules.set(key, schedule);
        if (timestamp >= schedule.nextEvaluationAt && !this.inFlight.has(key)) {
          schedule.nextEvaluationAt = timestamp + intervalMs;
          dueRules.push({ namespace, rule });
        }
      }
    }

    for (const [key, schedule] of this.schedules) {
      if (!seenSchedules.has(key)) {
        this.stateStore.clear(schedule.namespace, schedule.uid);
        this.schedules.delete(key);
      }
    }

    for (const existing of this.stateStore.listRules()) {
      if (!seenSchedules.has(this.scheduleKey(existing.namespace, existing.ruleUid))) {
        this.stateStore.clear(existing.namespace, existing.ruleUid);
      }
    }

    return dueRules;
  }

  private async callProvider(context: Omit<AlertRuleEvaluationContext, "signal">, signal: AbortSignal): Promise<AlertRuleEvaluationResult> {
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => {
      timeoutController.abort(new Error(`Alert rule evaluation timed out after ${this.evaluationTimeoutMs}ms`));
    }, this.evaluationTimeoutMs);
    const evaluationSignal = AbortSignal.any([signal, timeoutController.signal]);
    const call = (async () => await this.options.provider.evaluate({ ...context, signal: evaluationSignal }))();
    this.providerCalls.add(call);
    void call.catch(() => undefined).finally(() => this.providerCalls.delete(call));
    try {
      // A provider that ignores its signal would otherwise hold the rule and its slot; its late result is dropped here.
      return await rejectOnAbort(call, evaluationSignal);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async evaluateRule(namespace: string, rule: ApiResource, timestamp: number, signal: AbortSignal): Promise<void> {
    const startedAt = this.now();
    const previousInstances = this.stateStore.list(namespace, rule.metadata.uid);
    const settings = ruleSettings(rule);
    let evaluations: AlertInstanceEvaluation[];
    try {
      const result = await this.callProvider({
        namespace,
        rule,
        scheduledAt: new Date(timestamp).toISOString(),
        previousInstances,
      }, signal);
      if (!result || !Array.isArray(result.instances)) {
        throw new TypeError("Alert rule evaluation provider must return an instances array");
      }
      evaluations = result.instances.map(instanceEvaluation);
      const evaluationKeys = new Set<string>();
      for (const evaluation of evaluations) {
        const key = alertInstanceKey(evaluation.labels);
        if (evaluationKeys.has(key)) {
          throw new TypeError("Alert rule evaluation provider returned duplicate instance labels");
        }
        evaluationKeys.add(key);
      }
      evaluations = applyNoDataToPreviousInstances(evaluations, previousInstances, settings);
      if (signal.aborted) {
        return;
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      const message = error instanceof Error ? error.message : "Alert rule evaluation failed";
      evaluations = previousInstances.length > 0
        ? previousInstances.map(({ labels }) => ({ labels, state: "Error", error: message }))
        : [{ labels: {}, state: "Error", error: message }];
    }

    const previousByKey = new Map(previousInstances.map((instance) => [alertInstanceKey(instance.labels), instance]));
    const seen = new Set<string>();
    const nextInstances: AlertInstanceSnapshot[] = [];
    for (const evaluation of evaluations) {
      const key = alertInstanceKey(evaluation.labels);
      seen.add(key);
      const snapshot = transitionAlertInstance(settings, previousByKey.get(key), evaluation, timestamp);
      nextInstances.push(snapshot);
    }

    const configuredMissingCount = rule.spec.missingSeriesEvalsToResolve;
    const missingSeriesEvalsToResolve = Number.isSafeInteger(configuredMissingCount) && (configuredMissingCount as number) >= 0
      ? configuredMissingCount as number
      : defaultMissingSeriesEvaluationsToResolve;
    for (const previous of previousInstances) {
      const key = alertInstanceKey(previous.labels);
      if (seen.has(key)) {
        continue;
      }
      const missing = applyMissingSeries(previous, settings, timestamp, missingSeriesEvalsToResolve);
      if (missing) {
        nextInstances.push(missing);
      }
    }

    const currentRule = this.options.store.get(alertRuleDefinition, namespace, rule.metadata.name);
    if (currentRule?.metadata.uid !== rule.metadata.uid || currentRule.metadata.generation !== rule.metadata.generation) {
      this.stateStore.clear(namespace, rule.metadata.uid);
      return;
    }
    this.stateStore.replace(namespace, rule.metadata.uid, nextInstances);
    const nextStatus = statusForInstances(
      currentRule.status ?? {},
      nextInstances,
      new Date(timestamp).toISOString(),
      Math.max(0, this.now() - startedAt),
      false,
      rule.spec.execErrState,
    );
    this.updateStatus(namespace, currentRule, nextStatus);
  }

  private writePausedStatus(namespace: string, rule: ApiResource, timestamp: number): void {
    const snapshots = this.stateStore.list(namespace, rule.metadata.uid);
    const previousStatus = rule.status ?? {};
    const lastEvaluationTime = typeof previousStatus.lastEvaluationTime === "string"
      ? previousStatus.lastEvaluationTime
      : new Date(timestamp).toISOString();
    const evaluationDuration = typeof previousStatus.evaluationDuration === "number" ? previousStatus.evaluationDuration : 0;
    const status = statusForInstances(previousStatus, snapshots, lastEvaluationTime, evaluationDuration, true, rule.spec.execErrState);
    this.updateStatus(namespace, rule, status);
  }

  private writeFailureStatus(namespace: string, rule: ApiResource, timestamp: number, message: string): void {
    const instances = this.stateStore.list(namespace, rule.metadata.uid);
    const errored = instances.length > 0
      ? instances.map((instance) => ({ ...instance, state: "Error" as const, stateSince: new Date(timestamp).toISOString(), lastEvaluationTime: new Date(timestamp).toISOString(), stateReason: "Evaluated" as const, lastError: message }))
      : [{ labels: {}, state: "Error" as const, stateSince: new Date(timestamp).toISOString(), lastEvaluationTime: new Date(timestamp).toISOString(), values: {}, stateReason: "Evaluated" as const, lastError: message }];
    this.stateStore.replace(namespace, rule.metadata.uid, errored);
    this.updateStatus(namespace, rule, statusForInstances(rule.status ?? {}, errored, new Date(timestamp).toISOString(), 0));
  }

  private updateStatus(namespace: string, rule: ApiResource, status: Record<string, unknown>): void {
    if (!statusIsChanged(rule.status ?? {}, status)) {
      return;
    }
    try {
      validateAlertingStatus(alertRuleDefinition, status);
      this.options.store.updateStatus(alertRuleDefinition, namespace, rule.metadata.name, status, rule.metadata.resourceVersion);
    } catch (error) {
      if (!(error instanceof ResourceStoreError) || error.statusCode !== 409) {
        throw error;
      }
    }
  }

  private scheduleKey(namespace: string, uid: string): string {
    return `${namespace}\u0000${uid}`;
  }
}
