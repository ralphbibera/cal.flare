import { ErrorCode as CalErrorCode } from "@calcom/lib/errorCodes";
import { ErrorWithCode } from "@calcom/lib/errors";
import { HttpError } from "@calcom/lib/http-error";
import { betterAuth } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import type { setSessionCookie } from "better-auth/cookies";
import { deleteSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { authorizeCredentials, authorizeCredentialsForRequest } from "./authorizeCredentials";
import { betterAuthOptions } from "./better-auth";
import { createCalMagicLink } from "./cal-magic-link";
import type { OAuthProvidersConfig } from "./cal-oauth";
import {
  createCalOAuth,
  enabledOAuthProviders,
  readOAuthProvidersConfig,
  socialProviderOptions,
} from "./cal-oauth";
import { projectCalServerSession } from "./cal-server-session";
import { browserSession, credentialSession } from "./cal-session";
import {
  calSessionUpdateSchema,
  getCalSessionSettings,
  refreshCalSession,
  updateCalSession,
} from "./cal-session-policy";
import { createCalSessionStore } from "./cal-session-store";
import { ErrorCode } from "./ErrorCode";
import type { OAuthSignInPort } from "./OAuthSignIn.types";
import type { CredentialPolicy } from "./request-context";
import { getAuthRequestSessionCache, invalidateAuthRequestSessionCache } from "./request-context";

type AuthConfig = Parameters<typeof betterAuthOptions>[0] & {
  webappURL: string;
  credentialPolicy?: CredentialPolicy;
  oauth?: OAuthProvidersConfig;
  // Social sign-in stays off without it, so a caller that never serves /api/auth cannot start OAuth.
  oauthSignIn?: OAuthSignInPort;
  sendMagicLinkEmail?: Parameters<typeof createCalMagicLink>[0]["sendMagicLinkEmail"];
};
type EndpointContext = Parameters<typeof setSessionCookie>[0];

const credentialsBody = z.object({
  email: z.string().default(""),
  password: z.string().default(""),
  totpCode: z.string().default(""),
  backupCode: z.string().default(""),
  callbackUrl: z.string().optional(),
});
const calErrorCodes: ReadonlySet<string> = new Set(Object.values(ErrorCode));

function credentialError(error: unknown) {
  if (error instanceof HttpError && error.statusCode === 429)
    return APIError.from("TOO_MANY_REQUESTS", { code: "RATE_LIMIT_EXCEEDED", message: error.message });
  const message = error instanceof Error ? error.message : "";
  // Anything outside Cal's error vocabulary may carry internals, so it is reported as an internal error.
  const code = calErrorCodes.has(message) ? message : ErrorCode.InternalServerError;
  let status: "UNAUTHORIZED" | "FORBIDDEN" | "INTERNAL_SERVER_ERROR" = "UNAUTHORIZED";
  if (code === ErrorCode.InternalServerError) status = "INTERNAL_SERVER_ERROR";
  if (code === ErrorCode.UserAccountLocked) status = "FORBIDDEN";
  return APIError.from(status, { code: code.toUpperCase().replaceAll("-", "_"), message: code });
}

function noStore(ctx: EndpointContext) {
  ctx.setHeader("cache-control", "private, no-cache, no-store");
  ctx.setHeader("pragma", "no-cache");
  ctx.setHeader("expires", "0");
}

export function createCalCredentialsAuth(config: AuthConfig) {
  const coreOptions = betterAuthOptions(config);
  const sessions = createCalSessionStore(config);
  const origin = new URL(config.baseURL).origin;

  function callback(requested?: string) {
    if (!requested) return origin;
    if (requested.startsWith("/")) return `${origin}${requested}`;
    try {
      const parsed = new URL(requested);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.hostname === new URL(config.webappURL).hostname
      )
        return requested;
    } catch {
      return origin;
    }
    return origin;
  }

  const { oauthSignIn } = config;
  // Shared by the provider registration and the endpoint that advertises them to the booking overlay.
  const oauthProviders = oauthSignIn ? (config.oauth ?? readOAuthProvidersConfig()) : undefined;
  const auth = betterAuth({
    ...coreOptions,
    ...(oauthSignIn &&
      oauthProviders && {
        socialProviders: socialProviderOptions(oauthProviders, config.baseURL),
        disabledPaths: [
          // The core disables social sign-in; only Cal's callbacks below may complete it.
          ...(coreOptions.disabledPaths ?? []).filter((path) => path !== "/sign-in/social"),
          // Its session carries no Cal claims; /callback/google and /callback/azure-ad are Cal endpoints.
          "/callback/microsoft",
        ],
      }),
    databaseHooks: {
      session: {
        create: { after: async () => invalidateAuthRequestSessionCache() },
        update: { after: async () => invalidateAuthRequestSessionCache() },
        delete: { after: async () => invalidateAuthRequestSessionCache() },
      },
    },
    // Cal's authorizer owns throttling and its position in the credential guard order.
    rateLimit: { enabled: false },
    plugins: [
      ...createCalMagicLink({
        webappURL: config.webappURL,
        sessions,
        callback,
        sendMagicLinkEmail: config.sendMagicLinkEmail,
      }),
      ...(oauthSignIn && oauthProviders
        ? [
            createCalOAuth({
              webappURL: config.webappURL,
              sessions,
              callback,
              oauthSignIn,
            }),
          ]
        : []),
      {
        id: "cal-credentials",
        endpoints: {
          calCredentials: createAuthEndpoint(
            "/sign-in/cal-credentials",
            { method: "POST", body: credentialsBody, use: [formCsrfMiddleware] },
            async (ctx) => {
              noStore(ctx);
              const { callbackUrl, ...credentials } = ctx.body;
              let user;
              try {
                user = config.credentialPolicy
                  ? await authorizeCredentialsForRequest(credentials, config.credentialPolicy)
                  : await authorizeCredentials(credentials);
              } catch (error) {
                throw credentialError(error);
              }
              const issued = credentialSession(user);
              await sessions.issue(ctx, { ...issued, ...(await getCalSessionSettings(user.id)) });
              return ctx.json({
                redirect: Boolean(callbackUrl),
                url: callback(callbackUrl),
                user: browserSession(issued.claims, issued.profile).user,
              });
            }
          ),
          calOAuthProviders: createAuthEndpoint("/cal/oauth-providers", { method: "GET" }, async (ctx) => {
            noStore(ctx);
            return ctx.json({ providers: oauthProviders ? enabledOAuthProviders(oauthProviders) : [] });
          }),
          getSession: createAuthEndpoint(
            "/get-session",
            { method: "GET", requireHeaders: true },
            async (ctx) => {
              noStore(ctx);
              const stored = await sessions.readFresh(ctx);
              if (!stored) {
                invalidateAuthRequestSessionCache();
                if (ctx.getCookie(ctx.context.authCookies.sessionToken.name)) deleteSessionCookie(ctx);
                return ctx.json(null);
              }
              let snapshot: Awaited<ReturnType<typeof refreshCalSession>>;
              try {
                snapshot = await refreshCalSession(stored);
              } catch (error) {
                if (error instanceof ErrorWithCode && error.code === CalErrorCode.Forbidden)
                  throw APIError.from("FORBIDDEN", { code: "FORBIDDEN", message: "forbidden" });
                throw error;
              }
              const result = await sessions.renewChecked(ctx, {
                ...snapshot,
                sessionTimeout: (await getCalSessionSettings(stored.claims.id)).sessionTimeout,
                expectedUpdatedAt: stored.session.updatedAt,
              });
              if (result.status === "invalid") {
                invalidateAuthRequestSessionCache();
                if (ctx.getCookie(ctx.context.authCookies.sessionToken.name)) deleteSessionCookie(ctx);
                return ctx.json(null);
              }
              return ctx.json(browserSession(result.session.claims, result.session.profile));
            }
          ),
          calUpdateSession: createAuthEndpoint(
            "/cal/update-session",
            {
              method: "POST",
              body: z.object({ data: calSessionUpdateSchema.optional() }).optional(),
              requireHeaders: true,
            },
            async (ctx) => {
              noStore(ctx);
              const stored = await sessions.readFresh(ctx);
              if (!stored) {
                invalidateAuthRequestSessionCache();
                throw APIError.from("UNAUTHORIZED", { code: "UNAUTHORIZED", message: "unauthorized" });
              }
              const data = ctx.body?.data ?? {};
              let current = stored;
              for (let attempt = 0; attempt < 2; attempt++) {
                let snapshot: Awaited<ReturnType<typeof refreshCalSession>>;
                try {
                  snapshot = await updateCalSession(current, data);
                } catch (error) {
                  if (error instanceof ErrorWithCode && error.code === CalErrorCode.Forbidden)
                    throw APIError.from("FORBIDDEN", { code: "FORBIDDEN", message: "forbidden" });
                  throw error;
                }
                const result = await sessions.renewChecked(ctx, {
                  ...snapshot,
                  sessionTimeout: (await getCalSessionSettings(current.claims.id)).sessionTimeout,
                  expectedUpdatedAt: current.session.updatedAt,
                });
                if (result.status === "updated") {
                  return ctx.json(browserSession(result.session.claims, result.session.profile));
                }
                if (result.status === "invalid") {
                  invalidateAuthRequestSessionCache();
                  throw APIError.from("UNAUTHORIZED", { code: "UNAUTHORIZED", message: "unauthorized" });
                }
                current = result.session;
              }
              throw APIError.from("CONFLICT", { code: "CONFLICT", message: "session-update-conflict" });
            }
          ),
          calServerSession: createAuthEndpoint.serverOnly(
            { method: "GET", requireHeaders: true },
            async (ctx) => {
              const cache = getAuthRequestSessionCache();
              const generation = cache?.generation;
              const stored = await sessions.read(ctx);
              if (!stored) return null;
              const token = stored.session.token;
              if (cache && cache.generation === generation) {
                const cached = cache.serverSessionByToken.get(token);
                if (cached) {
                  const resolved = await cached;
                  return resolved && Date.parse(resolved.expires) > Date.now() ? resolved : null;
                }
              }
              const pending = projectCalServerSession({
                ...stored,
                expiresAt: stored.session.expiresAt,
              });
              if (cache && cache.generation === generation) {
                const tracked = pending.catch((error) => {
                  if (cache.generation === generation && cache.serverSessionByToken.get(token) === tracked) {
                    cache.serverSessionByToken.delete(token);
                  }
                  throw error;
                });
                cache.serverSessionByToken.set(token, tracked);
                return tracked;
              }
              return pending;
            }
          ),
          calSessionClaims: createAuthEndpoint.serverOnly(
            { method: "GET", requireHeaders: true },
            async (ctx) => {
              const stored = await sessions.read(ctx);
              return stored
                ? { claims: stored.claims, profile: stored.profile, expiresAt: stored.session.expiresAt }
                : null;
            }
          ),
        },
      },
    ],
  });

  return {
    options: auth.options,
    api: {
      getServerSession: auth.api.calServerSession,
      getSessionClaims: auth.api.calSessionClaims,
    },
    handler: (request: Request) => auth.handler(request),
  };
}

export type CalCredentialsServerPlugin = ReturnType<
  typeof createCalCredentialsAuth
>["options"]["plugins"][number];
