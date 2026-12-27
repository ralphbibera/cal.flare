import { AsyncLocalStorage } from "node:async_hooks";
import { ErrorCode } from "@calcom/lib/errorCodes";
import { ErrorWithCode } from "@calcom/lib/errors";
import { withD1Database } from "@calcom/prisma/d1";
import type { createCalCredentialsAuth } from "./cal-credentials-auth";
import type { CalServerSession } from "./cal-server-session";
import type { StoredCalSession } from "./cal-session-store";

export type CredentialPolicy = {
  encryptionKey: string | undefined;
  isDevelopment: boolean;
  isE2E: boolean;
  rateLimit: "disabled" | "enabled";
};
export type AuthRequestConfiguration = Parameters<typeof createCalCredentialsAuth>[0] & {
  credentialPolicy: CredentialPolicy;
};
type AuthRequestEnvironment =
  | (Pick<AuthRequestConfiguration, "NEXTAUTH_SECRET"> & { DB?: never })
  | AuthRequestConfiguration;

export type RequestSessionCache = {
  generation: number;
  storedByCookie: Map<string, Promise<StoredCalSession | null>>;
  serverSessionByToken: Map<string, Promise<CalServerSession | null>>;
};

type AuthRequestStore = {
  env: AuthRequestEnvironment;
  cache: RequestSessionCache | undefined;
  parent: AuthRequestStore | undefined;
};

const storageKey = Symbol.for("calflare.auth.request-scope");
const shared = globalThis as typeof globalThis & {
  [storageKey]?: AsyncLocalStorage<AuthRequestStore>;
};
// Vinext evaluates RSC and Pages modules separately within the same Worker isolate.
if (!shared[storageKey]) {
  shared[storageKey] = new AsyncLocalStorage<AuthRequestStore>();
}
const environment = shared[storageKey];

function createRequestSessionCache(): RequestSessionCache {
  return {
    generation: 0,
    storedByCookie: new Map(),
    serverSessionByToken: new Map(),
  };
}

function clearRequestSessionCache(cache: RequestSessionCache): void {
  cache.generation += 1;
  cache.storedByCookie.clear();
  cache.serverSessionByToken.clear();
}

export function withAuthRequestEnvironment<T>(env: AuthRequestEnvironment, callback: () => T): T {
  const current = environment.getStore();
  let cache: RequestSessionCache | undefined;
  if (env.DB !== undefined) {
    cache = current?.env === env ? current.cache : createRequestSessionCache();
  }
  const next: AuthRequestStore = { env, cache, parent: current };
  const run = () => environment.run(next, callback);
  return env.DB !== undefined ? withD1Database(env, run) : run();
}

export function getAuthRequestConfiguration(): AuthRequestConfiguration | undefined {
  const env = environment.getStore()?.env;
  return env?.DB !== undefined ? env : undefined;
}

export function getAuthRequestEnvironment(): AuthRequestEnvironment {
  const env = environment.getStore()?.env;
  if (!env) throw new ErrorWithCode(ErrorCode.InternalServerError, "Auth request binding is required");
  return env;
}

export function getAuthRequestSessionCache(
  config?: AuthRequestConfiguration
): RequestSessionCache | undefined {
  const store = environment.getStore();
  if (!store?.cache) return undefined;
  if (config && store.env !== config) return undefined;
  return store.cache;
}

export function invalidateAuthRequestSessionCache(): void {
  let store = environment.getStore();
  const mutatedDb = store?.env.DB;
  while (store) {
    if (store.cache && (mutatedDb === undefined || store.env.DB === mutatedDb)) {
      clearRequestSessionCache(store.cache);
    }
    store = store.parent;
  }
}
