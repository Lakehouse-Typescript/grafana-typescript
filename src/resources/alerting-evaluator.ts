export type AlertEvaluationState = "Normal" | "Alerting" | "NoData" | "Error";
export type AlertInstanceState = "Healthy" | "Pending" | "Firing" | "Recovering" | "NoData" | "Error";

export interface AlertInstanceEvaluation {
  labels: Record<string, string>;
  state: AlertEvaluationState;
  values?: Record<string, number>;
  error?: string;
}

export interface AlertInstanceSnapshot {
  labels: Record<string, string>;
  state: AlertInstanceState;
  evaluationCause?: "NoData" | "Error";
  stateSince: string;
  lastEvaluationTime: string;
  values: Record<string, number>;
  stateReason: "Evaluated" | "KeepLast";
  missingEvaluations?: number;
  pendingSince?: string;
  firingSince?: string;
  recoveringSince?: string;
  lastError?: string;
}

export interface AlertRuleEvaluationSettings {
  for?: string;
  keepFiringFor?: string;
  noDataState?: "NoData" | "Ok" | "Alerting" | "KeepLast";
  execErrState?: "Error" | "Ok" | "Alerting" | "KeepLast";
}

const durationUnits: Record<string, number> = {
  ms: 1,
  y: 365 * 24 * 60 * 60 * 1_000,
  w: 7 * 24 * 60 * 60 * 1_000,
  d: 24 * 60 * 60 * 1_000,
  h: 60 * 60 * 1_000,
  m: 60 * 1_000,
  s: 1_000,
};

function durationMilliseconds(value: string | undefined): number {
  if (!value || value === "0") {
    return 0;
  }
  let total = 0;
  for (const match of value.matchAll(/(\d+)(ms|y|w|d|h|m|s)/g)) {
    total += Number(match[1]) * (durationUnits[match[2]!] ?? 0);
  }
  return Number.isFinite(total) ? total : Number.MAX_SAFE_INTEGER;
}

function atTime(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function applyResolvedState(
  previous: AlertInstanceSnapshot | undefined,
  labels: Record<string, string>,
  timestamp: number,
  keepFiringForMs: number,
): AlertInstanceSnapshot {
  if (previous?.state === "Firing" && keepFiringForMs > 0) {
    const {
      pendingSince: _pendingSince,
      evaluationCause: _evaluationCause,
      missingEvaluations: _missingEvaluations,
      lastError: _lastError,
      ...prior
    } = previous;
    return {
      ...prior,
      state: "Recovering",
      stateSince: atTime(timestamp),
      lastEvaluationTime: atTime(timestamp),
      stateReason: "Evaluated",
      recoveringSince: atTime(timestamp),
    };
  }
  if (previous?.state === "Recovering" && keepFiringForMs > 0) {
    const recoveringSince = previous.recoveringSince ?? previous.stateSince;
    if (timestamp - Date.parse(recoveringSince) < keepFiringForMs) {
      const { evaluationCause: _evaluationCause, missingEvaluations: _missingEvaluations, lastError: _lastError, ...prior } = previous;
      return {
        ...prior,
        lastEvaluationTime: atTime(timestamp),
        stateReason: "Evaluated",
      };
    }
  }
  if (previous?.state === "Healthy") {
    const {
      pendingSince: _pendingSince,
      recoveringSince: _recoveringSince,
      evaluationCause: _evaluationCause,
      missingEvaluations: _missingEvaluations,
      lastError: _lastError,
      ...prior
    } = previous;
    return {
      ...prior,
      labels,
      state: "Healthy",
      lastEvaluationTime: atTime(timestamp),
      values: {},
      stateReason: "Evaluated",
    };
  }
  return {
    labels,
    state: "Healthy",
    stateSince: atTime(timestamp),
    lastEvaluationTime: atTime(timestamp),
    values: {},
    stateReason: "Evaluated",
  };
}

export function transitionAlertInstance(
  settings: AlertRuleEvaluationSettings,
  previous: AlertInstanceSnapshot | undefined,
  evaluation: AlertInstanceEvaluation,
  timestamp: number,
): AlertInstanceSnapshot {
  const forMs = durationMilliseconds(settings.for);
  const keepFiringForMs = durationMilliseconds(settings.keepFiringFor);
  const resultState = evaluation.state;
  const policy = resultState === "NoData" ? settings.noDataState ?? "NoData"
    : resultState === "Error" ? settings.execErrState ?? "Error"
      : undefined;

  if (policy === "NoData" || policy === "Error") {
    const state: AlertInstanceState = policy;
    const cause = resultState === "NoData" || resultState === "Error" ? resultState : undefined;
    const errorFields = evaluation.error ? { lastError: evaluation.error } : {};
    if (previous?.state === state) {
      const {
        missingEvaluations: _missingEvaluations,
        evaluationCause: _evaluationCause,
        lastError: _lastError,
        ...prior
      } = previous;
      return {
        ...prior,
        lastEvaluationTime: atTime(timestamp),
        values: evaluation.values ?? previous.values,
        stateReason: "Evaluated",
        ...errorFields,
      };
    }
    if (previous?.state === "Pending") {
      const pendingSince = previous.pendingSince ?? previous.stateSince;
      if (forMs > 0 && timestamp - Date.parse(pendingSince) < forMs) {
        const { evaluationCause: _evaluationCause, missingEvaluations: _missingEvaluations, lastError: _lastError, ...prior } = previous;
        return {
          ...prior,
          lastEvaluationTime: atTime(timestamp),
          values: evaluation.values ?? previous.values,
          stateReason: "Evaluated",
          ...(cause ? { evaluationCause: cause } : {}),
          ...errorFields,
        };
      }
    } else if (forMs > 0 && previous?.state !== "Recovering") {
      return {
        labels: evaluation.labels,
        state: "Pending",
        ...(cause ? { evaluationCause: cause } : {}),
        stateSince: atTime(timestamp),
        pendingSince: atTime(timestamp),
        lastEvaluationTime: atTime(timestamp),
        values: evaluation.values ?? {},
        stateReason: "Evaluated",
        ...errorFields,
      };
    }
    return {
      labels: evaluation.labels,
      state,
      stateSince: previous?.state === state ? previous.stateSince : atTime(timestamp),
      lastEvaluationTime: atTime(timestamp),
      values: evaluation.values ?? previous?.values ?? {},
      stateReason: "Evaluated",
      ...errorFields,
    };
  }

  if (policy === "KeepLast") {
    const cause = resultState === "NoData" || resultState === "Error" ? resultState : undefined;
    const errorFields = evaluation.error ? { lastError: evaluation.error } : {};
    if (previous?.state === "Firing") {
      const {
        pendingSince: _pendingSince,
        evaluationCause: _evaluationCause,
        missingEvaluations: _missingEvaluations,
        lastError: _lastError,
        ...prior
      } = previous;
      return {
        ...prior,
        lastEvaluationTime: atTime(timestamp),
        values: evaluation.values ?? previous.values,
        stateReason: "KeepLast",
        ...(cause ? { evaluationCause: cause } : {}),
        ...errorFields,
      };
    }
    if (previous?.state === "Pending") {
      const pendingSince = previous.pendingSince ?? previous.stateSince;
      if (timestamp - Date.parse(pendingSince) >= forMs) {
        return {
          labels: evaluation.labels,
          state: "Firing",
          stateSince: atTime(timestamp),
          firingSince: atTime(timestamp),
          lastEvaluationTime: atTime(timestamp),
          values: evaluation.values ?? previous.values,
          stateReason: "KeepLast",
          ...(cause ? { evaluationCause: cause } : {}),
          ...errorFields,
        };
      }
      const { evaluationCause: _evaluationCause, missingEvaluations: _missingEvaluations, lastError: _lastError, ...prior } = previous;
      return {
        ...prior,
        lastEvaluationTime: atTime(timestamp),
        values: evaluation.values ?? previous.values,
        stateReason: "KeepLast",
        ...(cause ? { evaluationCause: cause } : {}),
        ...errorFields,
      };
    }
    const resolved = applyResolvedState(previous, evaluation.labels, timestamp, keepFiringForMs);
    return {
      ...resolved,
      stateReason: "KeepLast",
      ...(cause ? { evaluationCause: cause } : {}),
      ...errorFields,
    };
  }

  const isAlerting = resultState === "Alerting" || policy === "Alerting";
  if (!isAlerting) {
    const resolved = applyResolvedState(previous, evaluation.labels, timestamp, keepFiringForMs);
    if (resultState === "NoData" || resultState === "Error") {
      return {
        ...resolved,
        evaluationCause: resultState,
        ...(evaluation.error ? { lastError: evaluation.error } : {}),
      };
    }
    return resolved;
  }

  if (previous?.state === "Firing" || previous?.state === "Recovering") {
    const {
      pendingSince: _pendingSince,
      recoveringSince: _recoveringSince,
      evaluationCause: _evaluationCause,
      missingEvaluations: _missingEvaluations,
      lastError: _lastError,
      ...prior
    } = previous;
    return {
      ...prior,
      state: "Firing",
      stateSince: previous.state === "Firing" ? previous.stateSince : atTime(timestamp),
      lastEvaluationTime: atTime(timestamp),
      values: evaluation.values ?? previous.values,
      stateReason: "Evaluated",
      firingSince: previous.firingSince ?? atTime(timestamp),
      ...(resultState === "NoData" || resultState === "Error" ? { evaluationCause: resultState } : {}),
      ...(evaluation.error ? { lastError: evaluation.error } : {}),
    };
  }

  const pendingSince = previous?.state === "Pending" ? previous.pendingSince ?? previous.stateSince : atTime(timestamp);
  if (forMs > 0 && timestamp - Date.parse(pendingSince) < forMs) {
    return {
      labels: evaluation.labels,
      state: "Pending",
      ...(resultState === "NoData" || resultState === "Error" ? { evaluationCause: resultState } : {}),
      stateSince: pendingSince,
      pendingSince,
      lastEvaluationTime: atTime(timestamp),
      values: evaluation.values ?? {},
      stateReason: "Evaluated",
    };
  }

  return {
    labels: evaluation.labels,
    state: "Firing",
    ...(resultState === "NoData" || resultState === "Error" ? { evaluationCause: resultState } : {}),
    stateSince: atTime(timestamp),
    firingSince: atTime(timestamp),
    lastEvaluationTime: atTime(timestamp),
    values: evaluation.values ?? {},
    stateReason: "Evaluated",
    ...(evaluation.error ? { lastError: evaluation.error } : {}),
  };
}
