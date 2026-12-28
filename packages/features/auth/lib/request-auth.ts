import { createCalCredentialsAuth } from "./cal-credentials-auth";
import type { AuthRequestConfiguration } from "./request-context";
import { invalidateAuthRequestSessionCache, withAuthRequestEnvironment } from "./request-context";

type CalCredentialsAuth = ReturnType<typeof createCalCredentialsAuth>;
type CalRequestAuth = {
  handler: (request: Request) => Promise<Response>;
  api: {
    getServerSession: (options: {
      headers: Headers;
    }) => ReturnType<CalCredentialsAuth["api"]["getServerSession"]>;
    getSessionClaims: (options: {
      headers: Headers;
    }) => ReturnType<CalCredentialsAuth["api"]["getSessionClaims"]>;
  };
};

const authCacheKey = Symbol.for("calflare.auth.request-auth-cache");
const shared = globalThis as typeof globalThis & {
  [authCacheKey]?: WeakMap<AuthRequestConfiguration, CalRequestAuth>;
};
// Vinext evaluates RSC and Pages modules separately within the same Worker isolate.
if (!shared[authCacheKey]) {
  shared[authCacheKey] = new WeakMap<AuthRequestConfiguration, CalRequestAuth>();
}
const requestAuthCache = shared[authCacheKey];

// Binds the Better Auth handler and Cal server reads to one request configuration.
export function createCalRequestAuth(config: AuthRequestConfiguration): CalRequestAuth {
  const cachedAuth = requestAuthCache.get(config);
  if (cachedAuth) return cachedAuth;

  const auth = createCalCredentialsAuth(config);
  const run = <T>(callback: () => T) => withAuthRequestEnvironment(config, callback);
  const instance: CalRequestAuth = {
    handler: (request: Request) =>
      run(async () => {
        try {
          const response = await auth.handler(request);
          if (request.method !== "GET" || response.headers.getSetCookie().length > 0) {
            invalidateAuthRequestSessionCache();
          }
          return response;
        } catch (error) {
          if (request.method !== "GET") {
            invalidateAuthRequestSessionCache();
          }
          throw error;
        }
      }),
    api: {
      getServerSession: (options: { headers: Headers }) => run(() => auth.api.getServerSession(options)),
      getSessionClaims: (options: { headers: Headers }) => run(() => auth.api.getSessionClaims(options)),
    },
  };
  requestAuthCache.set(config, instance);
  return instance;
}
