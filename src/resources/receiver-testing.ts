import type { ApiResource } from "./resource-store.js";

export interface ReceiverTestAlert {
  labels: Record<string, string>;
  annotations: Record<string, string>;
}

export interface ReceiverTestIntegration {
  type: string;
  version: string;
  settings: Record<string, unknown>;
  secureSettings: Record<string, string>;
  uid?: string;
  disableResolveMessage?: boolean;
}

export interface ReceiverIntegrationTestContext {
  receiverName: string;
  receiver?: ApiResource;
  integration: ReceiverTestIntegration;
  alert: ReceiverTestAlert;
  signal: AbortSignal;
}

export interface ReceiverIntegrationTestResult {
  error?: string;
}

export interface ReceiverIntegrationTester {
  test(context: ReceiverIntegrationTestContext): Promise<ReceiverIntegrationTestResult | void> | ReceiverIntegrationTestResult | void;
}

export class ReceiverIntegrationTestRegistry {
  private readonly testers = new Map<string, ReceiverIntegrationTester>();

  constructor(readonly timeoutMs = 10_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError("Receiver integration test timeout must be a positive safe integer");
    }
  }

  register(integrationType: string, tester: ReceiverIntegrationTester): this {
    const type = integrationType.trim().toLocaleLowerCase();
    if (!type) {
      throw new TypeError("A receiver integration type is required");
    }
    if (this.testers.has(type)) {
      throw new Error(`A receiver integration tester is already registered for ${integrationType}`);
    }
    this.testers.set(type, tester);
    return this;
  }

  get(integrationType: string): ReceiverIntegrationTester | undefined {
    return this.testers.get(integrationType.trim().toLocaleLowerCase());
  }
}
