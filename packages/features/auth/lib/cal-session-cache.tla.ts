/**
 * Formal TLA-ts model of the request-scoped auth/session cache and D1 session lifecycle.
 *
 * Traceability to implementation:
 * - `request-context.ts`: `RequestSessionCache` (`generation`, `storedByCookie`, `serverSessionByToken`),
 *   per-request ALS isolation (`withAuthRequestEnvironment`), `invalidateAuthRequestSessionCache`.
 * - `request-auth.ts`: `WeakMap<AuthRequestConfiguration, CalRequestAuth>` per-request scope.
 * - `cal-session-store.ts`: `read`, `readFresh` (`readFromDatabase`), `renew`, `revoke`.
 * - `cal-credentials-auth.ts`: `calServerSession` (generation-guarded projection cache), `calSessionClaims`,
 *   `getSession`, `calUpdateSession`.
 * - `cal-session-policy.ts`: `updateCalSession` email ownership check and immutable `claims.id`.
 *
 * Modeling abstractions & finite bounds:
 * - Two concurrent request scopes (`r1`, `r2`), each with an independent `AuthRequestConfiguration` cache.
 * - Two signed session cookies (`c1` owned by `calUserId = 1`, `c2` owned by `calUserId = 2`).
 * - Monotonic `cache.generation` comparison (`cache.generation === capturedGeneration`) is modeled via
 *   `pendingServerSession[req].invalidatedByMutation` (isomorphic: becomes `true` iff `invalidateRequestCache`
 *   ran between `beginGetServerSession` and `finishGetServerSession`).
 * - `c1` exercises all session mutations (`renew`, `updateCalSession` across same/foreign/new emails, `revoke`,
 *   expiry), while `c2` exercises concurrent multi-cookie / multi-user isolation, revocation, and expiry.
 * - Discrete clock `now` in `0 | 1` (initial `expiresAt = 1`, renewed `expiresAt = 2`).
 *
 * Run: `bunx --bun tla packages/features/auth/lib/cal-session-cache.tla.ts`
 */

type RequestId = "r1" | "r2";
type CookieId = "c1" | "c2";
type UserId = 1 | 2;
type Locale = "de" | "ja";
type Email = "u1@cal.test" | "u2@cal.test" | "u1-new@cal.test";
type Tick = 0 | 1;
type Rev = 0 | 1;

type SessionRow = {
  calUserId: UserId;
  claimsUserId: UserId;
  email: Email;
  locale: Locale;
  expiresAt: 1 | 2;
  rev: Rev;
};

type CachedStored =
  | { kind: "empty" }
  | { kind: "null" }
  | {
      kind: "session";
      calUserId: UserId;
      claimsUserId: UserId;
      email: Email;
      locale: Locale;
      expiresAt: 1 | 2;
      rev: Rev;
    };

type CachedServerSession =
  | { kind: "empty" }
  | { kind: "null" }
  | {
      kind: "session";
      userId: UserId;
      email: Email;
      locale: Locale;
      expiresAt: 1 | 2;
      rev: Rev;
    };

type RequestCache = {
  storedByCookie: Record<CookieId, CachedStored>;
  serverSessionByToken: Record<CookieId, CachedServerSession>;
  revokedInRequest: Record<CookieId, boolean>;
  minFreshRev: Record<CookieId, Rev>;
};

type PendingServerSession = {
  cookie: CookieId;
  invalidatedByMutation: boolean;
  stored: SessionRow;
};

type PendingRenew = {
  cookie: CookieId;
  calUserId: UserId;
  claimsUserId: UserId;
  email: Email;
  locale: Locale;
};

const D1_USERS: Record<UserId, Email> = {
  1: "u1@cal.test",
  2: "u2@cal.test",
};

const COOKIE_OWNER: Record<CookieId, UserId> = {
  c1: 1,
  c2: 2,
};

function emptyCache(): RequestCache {
  return {
    storedByCookie: { c1: { kind: "empty" }, c2: { kind: "empty" } },
    serverSessionByToken: { c1: { kind: "empty" }, c2: { kind: "empty" } },
    revokedInRequest: { c1: false, c2: false },
    minFreshRev: { c1: 0, c2: 0 },
  };
}

let now: Tick = 0;

const d1Sessions: Record<CookieId, SessionRow | null> = {
  c1: {
    calUserId: 1,
    claimsUserId: 1,
    email: "u1@cal.test",
    locale: "de",
    expiresAt: 1,
    rev: 0,
  },
  c2: {
    calUserId: 2,
    claimsUserId: 2,
    email: "u2@cal.test",
    locale: "de",
    expiresAt: 1,
    rev: 0,
  },
};

const everRevoked: Record<CookieId, boolean> = { c1: false, c2: false };
const everExpired: Record<CookieId, boolean> = { c1: false, c2: false };
let resurrected = false;
let crossLeakDetected = false;

const requestCaches: Record<RequestId, RequestCache> = {
  r1: emptyCache(),
  r2: emptyCache(),
};

const pendingServerSession: Record<RequestId, PendingServerSession | null> = {
  r1: null,
  r2: null,
};

let pendingRenew: PendingRenew | null = null;
let pendingRenewReq: RequestId = "r1";

function readFromDatabase(cookie: CookieId): SessionRow | null {
  const row = d1Sessions[cookie];
  if (!row || row.expiresAt <= now) return null;
  if (row.calUserId !== row.claimsUserId) return null;
  return { ...row };
}

function invalidateRequestCache(req: RequestId): void {
  const cache = requestCaches[req];
  cache.storedByCookie = { c1: { kind: "empty" }, c2: { kind: "empty" } };
  cache.serverSessionByToken = { c1: { kind: "empty" }, c2: { kind: "empty" } };
  const inFlight = pendingServerSession[req];
  if (inFlight !== null) {
    pendingServerSession[req] = { ...inFlight, invalidatedByMutation: true };
  }
}

function readCachedSession(req: RequestId, cookie: CookieId): SessionRow | null {
  const cache = requestCaches[req];
  const entry = cache.storedByCookie[cookie];
  if (entry.kind === "null") return null;
  if (entry.kind === "session") {
    return entry.expiresAt > now
      ? {
          calUserId: entry.calUserId,
          claimsUserId: entry.claimsUserId,
          email: entry.email,
          locale: entry.locale,
          expiresAt: entry.expiresAt,
          rev: entry.rev,
        }
      : null;
  }
  const fresh = readFromDatabase(cookie);
  cache.storedByCookie[cookie] = fresh
    ? {
        kind: "session",
        calUserId: fresh.calUserId,
        claimsUserId: fresh.claimsUserId,
        email: fresh.email,
        locale: fresh.locale,
        expiresAt: fresh.expiresAt,
        rev: fresh.rev,
      }
    : { kind: "null" };
  return fresh;
}

function emailBelongsToOtherUser(email: Email, calUserId: UserId): boolean {
  const otherUser: UserId = calUserId === 1 ? 2 : 1;
  return D1_USERS[otherUser] === email;
}

// Action: `getCalSessionLocale` -> `calSessionClaims` -> `sessions.read(ctx)`
export function getSessionLocale(req: RequestId, cookie: CookieId): void {
  const stored = readCachedSession(req, cookie);
  if (stored && stored.calUserId !== COOKIE_OWNER[cookie]) {
    crossLeakDetected = true;
  }
}

// Action (part 1): `calServerSession` before `await sessions.read(ctx)` settles
export function beginGetServerSession(req: RequestId, cookie: CookieId): void {
  if (pendingServerSession[req] !== null) return;
  const stored = readCachedSession(req, cookie);
  if (!stored) return;
  pendingServerSession[req] = { cookie, invalidatedByMutation: false, stored };
}

// Action (part 2): `calServerSession` resumes after `await sessions.read(ctx)` and writes `serverSessionByToken`
export function finishGetServerSession(req: RequestId): void {
  const pending = pendingServerSession[req];
  if (!pending) return;
  pendingServerSession[req] = null;

  const cache = requestCaches[req];
  const { cookie, invalidatedByMutation, stored } = pending;

  if (!invalidatedByMutation) {
    const cached = cache.serverSessionByToken[cookie];
    if (cached.kind === "session") {
      if (cached.expiresAt > now && cached.userId !== COOKIE_OWNER[cookie]) {
        crossLeakDetected = true;
      }
      return;
    }
    if (cached.kind === "null") return;
  }

  const projected: CachedServerSession =
    stored.expiresAt > now
      ? {
          kind: "session",
          userId: stored.claimsUserId,
          email: stored.email,
          locale: stored.locale,
          expiresAt: stored.expiresAt,
          rev: stored.rev,
        }
      : { kind: "null" };

  if (projected.kind === "session" && projected.userId !== COOKIE_OWNER[cookie]) {
    crossLeakDetected = true;
  }

  // Generation guard prevents an in-flight read from writing stale claims after a mid-request invalidation.
  if (!invalidatedByMutation) {
    cache.serverSessionByToken[cookie] = projected;
  }
}

// Action (part 1): `getSession` / `sessions.renew` reads fresh D1 state before atomic UPDATE
export function beginRenew(req: RequestId): void {
  if (pendingRenew !== null) return;
  const cookie: CookieId = "c1";
  const current = readFromDatabase(cookie);
  if (!current) {
    if (
      requestCaches[req].storedByCookie[cookie].kind === "session" ||
      requestCaches[req].serverSessionByToken[cookie].kind === "session"
    ) {
      invalidateRequestCache(req);
    }
    return;
  }
  if (current.rev >= 1 && current.expiresAt === 2) return;
  pendingRenewReq = req;
  pendingRenew = {
    cookie,
    calUserId: current.calUserId,
    claimsUserId: current.claimsUserId,
    email: current.email,
    locale: current.locale,
  };
}

// Action (part 2): `sessions.renew` executes atomic `UPDATE ... WHERE token=? AND userId=? AND expiresAt>?`
export function commitRenew(): void {
  if (pendingRenew === null) return;
  const { cookie, calUserId, claimsUserId, email, locale } = pendingRenew;
  const req = pendingRenewReq;
  pendingRenew = null;

  const row = d1Sessions[cookie];
  if (row !== null && row.calUserId === calUserId && row.expiresAt > now) {
    const nextRev: Rev = 1;
    d1Sessions[cookie] = {
      calUserId: row.calUserId,
      claimsUserId,
      email,
      locale,
      expiresAt: 2,
      rev: nextRev,
    };
    requestCaches[req].minFreshRev[cookie] = nextRev;
    if (everRevoked[cookie] || everExpired[cookie]) {
      resurrected = true;
    }
  }
  invalidateRequestCache(req);
}

// Action: `/api/auth/cal/update-session` (`readFresh` -> `updateCalSession` -> `sessions.renew`)
export function updateCalSession(req: RequestId, nextEmail: Email): void {
  const cookie: CookieId = "c1";
  const current = readFromDatabase(cookie);
  if (!current) {
    if (
      requestCaches[req].storedByCookie[cookie].kind === "session" ||
      requestCaches[req].serverSessionByToken[cookie].kind === "session"
    ) {
      invalidateRequestCache(req);
    }
    return;
  }
  if (current.rev >= 1) return;
  if (nextEmail !== current.email && emailBelongsToOtherUser(nextEmail, current.calUserId)) {
    return;
  }

  const row = d1Sessions[cookie];
  if (row !== null && row.calUserId === current.calUserId && row.expiresAt > now) {
    const nextRev: Rev = 1;
    d1Sessions[cookie] = {
      calUserId: row.calUserId,
      claimsUserId: current.claimsUserId,
      email: nextEmail,
      locale: "ja",
      expiresAt: 2,
      rev: nextRev,
    };
    requestCaches[req].minFreshRev[cookie] = nextRev;
    if (everRevoked[cookie] || everExpired[cookie]) {
      resurrected = true;
    }
  }
  invalidateRequestCache(req);
}

// Action: `sessions.revoke` / `/api/auth/sign-out`
export function revoke(req: RequestId, cookie: CookieId): void {
  if (d1Sessions[cookie] === null) return;
  d1Sessions[cookie] = null;
  everRevoked[cookie] = true;
  requestCaches[req].revokedInRequest[cookie] = true;
  invalidateRequestCache(req);
}

// Action: concurrent wall-clock advance causing session expiry in D1
export function advanceTime(): void {
  if (now >= 1) return;
  now = 1;
  for (const cookie of ["c1", "c2"] as const) {
    const row = d1Sessions[cookie];
    if (row !== null && row.expiresAt <= now) {
      everExpired[cookie] = true;
    }
  }
}

// Action: request completes and a new request begins with a fresh `AuthRequestConfiguration` / ALS frame
export function resetRequest(req: RequestId): void {
  if (
    requestCaches[req].storedByCookie.c1.kind === "empty" &&
    requestCaches[req].storedByCookie.c2.kind === "empty" &&
    requestCaches[req].serverSessionByToken.c1.kind === "empty" &&
    requestCaches[req].serverSessionByToken.c2.kind === "empty" &&
    !requestCaches[req].revokedInRequest.c1 &&
    !requestCaches[req].revokedInRequest.c2 &&
    requestCaches[req].minFreshRev.c1 === 0 &&
    requestCaches[req].minFreshRev.c2 === 0 &&
    pendingServerSession[req] === null
  ) {
    return;
  }
  requestCaches[req] = emptyCache();
  pendingServerSession[req] = null;
}

// Invariant (1): Zero cross-request or cross-cookie session leakage
export function noCrossRequestOrCrossCookieLeakage(): boolean {
  if (crossLeakDetected) return false;
  for (const req of ["r1", "r2"] as const) {
    const cache = requestCaches[req];
    for (const cookie of ["c1", "c2"] as const) {
      const owner = COOKIE_OWNER[cookie];
      const stored = cache.storedByCookie[cookie];
      if (stored.kind === "session" && (stored.calUserId !== owner || stored.claimsUserId !== owner)) {
        return false;
      }
      const projected = cache.serverSessionByToken[cookie];
      if (projected.kind === "session" && projected.userId !== owner) {
        return false;
      }
    }
  }
  return true;
}

// Invariant (2): Mid-request revoke/renew/updateCalSession never leaves stale claims in the request cache
export function noStaleClaimsAfterMidRequestMutation(): boolean {
  for (const req of ["r1", "r2"] as const) {
    const cache = requestCaches[req];
    for (const cookie of ["c1", "c2"] as const) {
      const stored = cache.storedByCookie[cookie];
      const projected = cache.serverSessionByToken[cookie];
      if (cache.revokedInRequest[cookie]) {
        if (stored.kind === "session" || projected.kind === "session") {
          return false;
        }
      }
      const minRev = cache.minFreshRev[cookie];
      if (stored.kind === "session" && stored.rev < minRev) {
        return false;
      }
      if (projected.kind === "session" && projected.rev < minRev) {
        return false;
      }
    }
  }
  return true;
}

// Invariant (3): A revoked or expired session can never be resurrected by a concurrent renew
export function noResurrectionOfRevokedOrExpiredSession(): boolean {
  if (resurrected) return false;
  for (const cookie of ["c1", "c2"] as const) {
    const row = d1Sessions[cookie];
    if (everRevoked[cookie] && row !== null) {
      return false;
    }
    if (everExpired[cookie] && row !== null && row.expiresAt > now) {
      return false;
    }
  }
  return true;
}

// Invariant (4): Principal identity (`calUserId`) never shifts across email updates
export function principalIdentityNeverShiftsAcrossEmailUpdates(): boolean {
  for (const cookie of ["c1", "c2"] as const) {
    const owner = COOKIE_OWNER[cookie];
    const row = d1Sessions[cookie];
    if (row !== null) {
      if (row.calUserId !== owner || row.claimsUserId !== owner) return false;
      if (emailBelongsToOtherUser(row.email, owner)) return false;
    }
    for (const req of ["r1", "r2"] as const) {
      const stored = requestCaches[req].storedByCookie[cookie];
      if (stored.kind === "session") {
        if (stored.calUserId !== owner || stored.claimsUserId !== owner) return false;
        if (emailBelongsToOtherUser(stored.email, owner)) return false;
      }
      const projected = requestCaches[req].serverSessionByToken[cookie];
      if (projected.kind === "session") {
        if (projected.userId !== owner) return false;
        if (emailBelongsToOtherUser(projected.email, owner)) return false;
      }
    }
  }
  return true;
}
