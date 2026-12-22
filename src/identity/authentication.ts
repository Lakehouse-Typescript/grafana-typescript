import type { GrafanaConfig } from "../config.js";
import type { UserIdentity, UserStore } from "./user-store.js";
import type { ServiceAccountStore } from "./service-account-store.js";

export interface AuthenticatedPrincipal {
  id: number;
  uid: string;
  login: string;
  email: string;
  name: string;
  organizationId: number;
  organizationRole: UserIdentity["organizationRole"] | "None";
  serverAdmin: boolean;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthenticatedIdentity {
  user: AuthenticatedPrincipal;
  method: "basic" | "session" | "service-account";
}

export interface LoginResult {
  user: UserIdentity;
  sessionToken: string;
}

export function parseBasicAuthorization(header: string | undefined): { login: string; password: string } | null {
  if (!header) {
    return null;
  }

  const separator = header.indexOf(" ");
  if (separator < 0 || header.slice(0, separator).toLowerCase() !== "basic") {
    return null;
  }

  const encodedCredentials = header.slice(separator + 1).trim();
  if (!encodedCredentials || /[^A-Za-z0-9+/=]/.test(encodedCredentials)) {
    return null;
  }

  const decodedCredentials = Buffer.from(encodedCredentials, "base64").toString("utf8");
  const colon = decodedCredentials.indexOf(":");
  if (colon < 0 || decodedCredentials.includes("\0")) {
    return null;
  }

  return {
    login: decodedCredentials.slice(0, colon),
    password: decodedCredentials.slice(colon + 1),
  };
}

export function parseBearerAuthorization(header: string | undefined): string | null {
  if (!header) {
    return null;
  }
  const separator = header.indexOf(" ");
  if (separator < 0 || header.slice(0, separator).toLowerCase() !== "bearer") {
    return null;
  }
  const token = header.slice(separator + 1).trim();
  return token && !/\s/.test(token) ? token : null;
}

export class AuthenticationService {
  constructor(
    private readonly users: UserStore,
    private readonly config: GrafanaConfig["auth"],
    private readonly serviceAccounts?: ServiceAccountStore,
  ) {}

  async authenticate(
    authorization: string | undefined,
    sessionToken: string | undefined,
  ): Promise<AuthenticatedIdentity | null> {
    if (this.config.basicAuthEnabled) {
      const credentials = parseBasicAuthorization(authorization);
      if (credentials) {
        const user = await this.users.authenticate(credentials.login, credentials.password);
        if (user) {
          return { user, method: "basic" };
        }
      }
    }

    if (sessionToken) {
      const user = this.users.getSessionUser(sessionToken, this.config.sessionMaximumInactiveMs);
      if (user) {
        return { user, method: "session" };
      }
    }

    const bearerToken = parseBearerAuthorization(authorization);
    if (bearerToken && this.serviceAccounts) {
      const serviceAccount = this.serviceAccounts.authenticateToken(bearerToken);
      if (serviceAccount) {
        return {
          user: {
            id: serviceAccount.id,
            uid: serviceAccount.uid,
            login: serviceAccount.login,
            email: "",
            name: serviceAccount.name,
            organizationId: serviceAccount.organizationId,
            organizationRole: serviceAccount.organizationRole,
            serverAdmin: false,
            disabled: serviceAccount.disabled,
            createdAt: serviceAccount.createdAt,
            updatedAt: serviceAccount.updatedAt,
          },
          method: "service-account",
        };
      }
    }

    return null;
  }

  async login(
    login: string,
    password: string,
    metadata: { clientIp?: string; userAgent?: string } = {},
  ): Promise<LoginResult | null> {
    const user = await this.users.authenticate(login, password);
    if (!user) {
      return null;
    }

    return {
      user,
      sessionToken: this.users.createSession(user.id, this.config.sessionMaximumLifetimeMs, Date.now(), metadata),
    };
  }

  logout(sessionToken: string | undefined): void {
    if (sessionToken) {
      this.users.revokeSession(sessionToken);
    }
  }
}
