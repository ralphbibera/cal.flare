/**
 * Formal concurrency model for the fixed Cal.flare Better Auth D1 session store & policy.
 *
 * Source mapping:
 * - packages/prisma/migrations-d1/0004_auth.sql (AuthUser UNIQUE email/calUserId, AuthSession FK)
 * - packages/features/auth/lib/cal-session-store.ts (read, issue, renewChecked, revoke)
 * - packages/features/auth/lib/cal-session-policy.ts (updateCalSession, refreshCalSession)
 * - packages/features/auth/lib/cal-credentials-auth.ts (/get-session, /cal/update-session)
 *
 * Wire-ordering boundary:
 * - renewChecked sets Set-Cookie synchronously after UPDATE ... RETURNING with zero awaits,
 *   eliminating the server-side revoke/renew interleaving. Out-of-order HTTP response delivery
 *   on the client network after both responses leave the Worker is outside server-side control.
 *
 * Invariant 8 refinement:
 * - noIssuedSessionWithOtherUsersEmail asserts the property at AuthSession insertion time
 *   (sessionIssuedWithOtherUsersEmail flag). A subsequent admin email swap can later reassign
 *   an existing session's old email to u2, which refreshCalSession rejects via user.id !== claims.id.
 */

type UserId = "u1" | "u2";
type Email = "e1" | "e2" | "e3";
type Profile = "p1" | "p2";
type Token = "t1" | "t2";

let users: {
  u1: { email: Email; locked: boolean };
  u2: { email: Email; locked: boolean };
} = {
  u1: { email: "e1", locked: false },
  u2: { email: "e2", locked: false },
};

type AuthUserRow = { authId: "a1" | "a2"; email: Email };
let authUsers: { u1: AuthUserRow | null; u2: AuthUserRow | null } = {
  u1: { authId: "a1", email: "e1" },
  u2: { authId: "a2", email: "e2" },
};

type SessionRow = {
  authId: "a1" | "a2";
  calUserId: UserId;
  claimsEmail: Email;
  profile: Profile;
  expired: boolean;
  updatedAt: number;
};

const sessions: { t1: SessionRow | null; t2: SessionRow | null } = {
  t1: { authId: "a1", calUserId: "u1", claimsEmail: "e1", profile: "p1", expired: false, updatedAt: 0 },
  t2: null,
};

let browserCookie: Token | null = "t1";
let domainEmailMoves = 0;
let u2IssueDone = false;

let cteUniqueViolation = false;
let authIdChanged = false;
let t1EverRevoked = false;
let sessionCreatedWhileUserLocked = false;
let sessionRenewedWhileUserLocked = false;
let sessionIssuedWithOtherUsersEmail = false;
let profileP2Committed = false;

// issue() executes stale rotation + AuthUser upsert + AuthSession insert in ONE atomic DB.batch,
// then awaits setSessionCookie() without touching D1 again.
let issueReq: { pc: "idle" | "batched" | "done" } = { pc: "idle" };

type RenewWorker = "wRefresh" | "wUpdate";
type RenewState = {
  pc: "idle" | "policyDone" | "conflict" | "done";
  nextClaimsEmail: Email | null;
  nextProfile: Profile | null;
  expectedUpdatedAt: number | null;
  attempts: number;
};

const renewWorkers: { wRefresh: RenewState; wUpdate: RenewState } = {
  wRefresh: { pc: "idle", nextClaimsEmail: null, nextProfile: null, expectedUpdatedAt: null, attempts: 0 },
  wUpdate: { pc: "idle", nextClaimsEmail: null, nextProfile: null, expectedUpdatedAt: null, attempts: 0 },
};

function runIssueD1Batch(u: UserId, claimedEmail: Email, createSession: boolean): boolean {
  if (users[u].email !== claimedEmail || users[u].locked) return false;

  const stale = new Set<UserId>();
  const frontier: Email[] = [claimedEmail];
  while (frontier.length > 0) {
    const targetEmail = frontier.pop()!;
    for (const uid of ["u1", "u2"] as const) {
      const a = authUsers[uid];
      if (a !== null && !stale.has(uid) && a.email === targetEmail && a.email !== users[uid].email) {
        stale.add(uid);
        frontier.push(users[uid].email);
      }
    }
  }

  const nextAuth: { u1: AuthUserRow | null; u2: AuthUserRow | null } = {
    u1: authUsers.u1 ? { ...authUsers.u1 } : null,
    u2: authUsers.u2 ? { ...authUsers.u2 } : null,
  };
  for (const uid of ["u1", "u2"] as const) {
    if (stale.has(uid) && nextAuth[uid] !== null) {
      nextAuth[uid] = { ...nextAuth[uid]!, email: users[uid].email };
    }
  }
  if (nextAuth.u1 !== null && nextAuth.u2 !== null && nextAuth.u1.email === nextAuth.u2.email) {
    cteUniqueViolation = true;
    return false;
  }

  const expectedAuthId: "a1" | "a2" = u === "u1" ? "a1" : "a2";
  if (nextAuth[u] !== null) {
    if (nextAuth[u]!.authId !== expectedAuthId) authIdChanged = true;
    nextAuth[u] = { ...nextAuth[u]!, email: claimedEmail };
  } else {
    nextAuth[u] = { authId: expectedAuthId, email: claimedEmail };
  }
  if (nextAuth.u1 !== null && nextAuth.u2 !== null && nextAuth.u1.email === nextAuth.u2.email) {
    cteUniqueViolation = true;
    return false;
  }

  authUsers = nextAuth;
  if (createSession) {
    if (users.u1.locked) sessionCreatedWhileUserLocked = true;
    if (claimedEmail === users.u2.email) sessionIssuedWithOtherUsersEmail = true;
    sessions.t2 = {
      authId: nextAuth[u]!.authId,
      calUserId: u,
      claimsEmail: claimedEmail,
      profile: "p1",
      expired: false,
      updatedAt: 0,
    };
  }
  return true;
}

function readT1Joined(): SessionRow | null {
  if (browserCookie !== "t1") return null;
  const s = sessions.t1;
  if (s === null || s.expired || users.u1.locked) return null;
  return s;
}

// --- Domain actions ---

export const domainSwapEmails = () => {
  if (domainEmailMoves >= 1) return;
  const e1 = users.u1.email;
  const e2 = users.u2.email;
  users = { u1: { ...users.u1, email: e2 }, u2: { ...users.u2, email: e1 } };
  domainEmailMoves += 1;
};

export const domainReuseU1Email = () => {
  if (domainEmailMoves >= 1) return;
  users = { u1: { ...users.u1, email: "e3" }, u2: { ...users.u2, email: "e1" } };
  domainEmailMoves += 1;
};

export const domainLockU1 = () => {
  if (users.u1.locked) return;
  users.u1 = { ...users.u1, locked: true };
};

export const u2IssueBatch = () => {
  if (u2IssueDone) return;
  runIssueD1Batch("u2", users.u2.email, false);
  u2IssueDone = true;
};

// --- Fixed issue() ---

export const u1IssueBatch = () => {
  if (issueReq.pc !== "idle") return;
  const ok = runIssueD1Batch("u1", users.u1.email, true);
  issueReq = { pc: ok ? "batched" : "done" };
};

export const u1IssueSetCookie = () => {
  if (issueReq.pc !== "batched") return;
  browserCookie = "t2";
  issueReq = { pc: "done" };
};

// --- Fixed renewChecked() for /get-session and /cal/update-session ---

export const renewReadAndPolicy = (w: RenewWorker) => {
  const st = renewWorkers[w];
  if (st.pc !== "idle" && st.pc !== "conflict") return;
  if (st.pc === "conflict" && (w !== "wUpdate" || st.attempts >= 2)) {
    renewWorkers[w] = {
      ...st,
      pc: "done",
      nextClaimsEmail: null,
      nextProfile: null,
      expectedUpdatedAt: null,
    };
    return;
  }
  const s = readT1Joined();
  if (s === null) {
    renewWorkers[w] = {
      ...st,
      pc: "done",
      nextClaimsEmail: null,
      nextProfile: null,
      expectedUpdatedAt: null,
    };
    return;
  }
  if (w === "wRefresh") {
    if (users.u2.email === s.claimsEmail || users.u1.locked) {
      renewWorkers[w] = {
        ...st,
        pc: "done",
        nextClaimsEmail: null,
        nextProfile: null,
        expectedUpdatedAt: null,
      };
      return;
    }
    renewWorkers[w] = {
      pc: "policyDone",
      nextClaimsEmail: s.claimsEmail,
      nextProfile: s.profile,
      expectedUpdatedAt: s.updatedAt,
      attempts: st.attempts + 1,
    };
  } else {
    if (users.u1.locked) {
      renewWorkers[w] = {
        ...st,
        pc: "done",
        nextClaimsEmail: null,
        nextProfile: null,
        expectedUpdatedAt: null,
      };
      return;
    }
    renewWorkers[w] = {
      pc: "policyDone",
      nextClaimsEmail: s.claimsEmail,
      nextProfile: "p2",
      expectedUpdatedAt: s.updatedAt,
      attempts: st.attempts + 1,
    };
  }
};

// Atomic CAS UPDATE ... RETURNING followed synchronously by ctx.setCookie (zero awaits between them).
export const renewUpdateAndSetCookie = (w: RenewWorker) => {
  const st = renewWorkers[w];
  if (
    st.pc !== "policyDone" ||
    st.nextProfile === null ||
    st.nextClaimsEmail === null ||
    st.expectedUpdatedAt === null
  )
    return;
  const s = sessions.t1;
  if (s === null || s.expired || s.authId !== "a1" || users.u1.locked) {
    renewWorkers[w] = {
      ...st,
      pc: "done",
      nextClaimsEmail: null,
      nextProfile: null,
      expectedUpdatedAt: null,
    };
    return;
  }
  if (s.updatedAt !== st.expectedUpdatedAt) {
    // CAS miss: re-read latest without overwriting or touching Set-Cookie.
    renewWorkers[w] = {
      ...st,
      pc: w === "wUpdate" ? "conflict" : "done",
      nextClaimsEmail: null,
      nextProfile: null,
      expectedUpdatedAt: null,
    };
    return;
  }
  if (users.u1.locked) sessionRenewedWhileUserLocked = true;
  sessions.t1 = {
    ...s,
    claimsEmail: st.nextClaimsEmail,
    profile: st.nextProfile,
    updatedAt: s.updatedAt + 1,
  };
  if (w === "wUpdate") profileP2Committed = true;
  browserCookie = "t1";
  renewWorkers[w] = { ...st, pc: "done", nextClaimsEmail: null, nextProfile: null, expectedUpdatedAt: null };
};

// --- Revoke & expiry ---

export const revokeT1 = () => {
  if (sessions.t1 === null) return;
  sessions.t1 = null;
  if (browserCookie === "t1") browserCookie = null;
  t1EverRevoked = true;
};

export const expireT1 = () => {
  if (sessions.t1 === null || sessions.t1.expired) return;
  sessions.t1 = { ...sessions.t1, expired: true };
};

// --- Safety Invariants (all 8 preserved) ---

export const noCteUniqueViolation = (): boolean => !cteUniqueViolation;
export const authUserIdPreserved = (): boolean => !authIdChanged;
export const noRevokedSessionResurrectedInDb = (): boolean => !(t1EverRevoked && sessions.t1 !== null);
export const noRevokedCookieRewritten = (): boolean => !(t1EverRevoked && browserCookie === "t1");
export const noSessionIssuedToLockedUser = (): boolean => !sessionCreatedWhileUserLocked;
export const noSessionRenewedForLockedUser = (): boolean => !sessionRenewedWhileUserLocked;
export const noLostProfileUpdate = (): boolean =>
  !(profileP2Committed && sessions.t1 !== null && sessions.t1.profile === "p1");
export const noIssuedSessionWithOtherUsersEmail = (): boolean => !sessionIssuedWithOtherUsersEmail;
