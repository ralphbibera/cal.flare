import { ErrorCode } from "@calcom/lib/errorCodes";
import { ErrorWithCode } from "@calcom/lib/errors";
import type { D1Environment } from "@calcom/prisma/d1";
import { deleteSessionCookie, setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import type { CalClaims, CalProfileContext } from "./cal-session";
import { calClaimsSchema, profileContextSchema, sessionExpiresAt } from "./cal-session";
import { getAuthRequestSessionCache, invalidateAuthRequestSessionCache } from "./request-context";

type SessionContext = Parameters<typeof setSessionCookie>[0];
type BetterAuthSessionArg = Parameters<typeof setSessionCookie>[1];
type StoredCalUser = BetterAuthSessionArg["user"] & { calUserId: number };
type StoredCalSessionRow = BetterAuthSessionArg["session"] & {
  calClaims: CalClaims;
  profileContext: CalProfileContext | null;
};

export type StoredCalSession = {
  session: StoredCalSessionRow;
  user: StoredCalUser;
  claims: CalClaims;
  profile: CalProfileContext;
};

export type RenewSessionResult =
  | { status: "updated"; session: StoredCalSession }
  | { status: "conflict"; session: StoredCalSession }
  | { status: "invalid" };

const authUserRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.union([z.number(), z.boolean()]).transform(Boolean),
  image: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  calUserId: z.number().int().positive(),
});

const authSessionRowSchema = z.object({
  id: z.string(),
  expiresAt: z.string(),
  token: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  userId: z.string(),
  calClaims: z.string(),
  profileContext: z.string().nullable(),
});

const joinedSessionRowSchema = z.object({
  sessionId: z.string(),
  sessionExpiresAt: z.string(),
  sessionToken: z.string(),
  sessionCreatedAt: z.string(),
  sessionUpdatedAt: z.string(),
  sessionIpAddress: z.string().nullable(),
  sessionUserAgent: z.string().nullable(),
  sessionUserId: z.string(),
  sessionCalClaims: z.string(),
  sessionProfileContext: z.string().nullable(),
  userId: z.string(),
  userName: z.string(),
  userEmail: z.string(),
  userEmailVerified: z.union([z.number(), z.boolean()]).transform(Boolean),
  userImage: z.string().nullable(),
  userCreatedAt: z.string(),
  userUpdatedAt: z.string(),
  userCalUserId: z.number().int().positive(),
});

function toStoredSession(
  userRow: z.infer<typeof authUserRowSchema>,
  sessionRow: z.infer<typeof authSessionRowSchema>
): StoredCalSession | null {
  const claims = calClaimsSchema.parse(JSON.parse(sessionRow.calClaims));
  const profile = profileContextSchema.parse(
    sessionRow.profileContext ? JSON.parse(sessionRow.profileContext) : null
  );
  if (userRow.calUserId !== claims.id) return null;
  const user: StoredCalUser = {
    id: userRow.id,
    name: userRow.name,
    email: userRow.email,
    emailVerified: userRow.emailVerified,
    image: userRow.image,
    createdAt: new Date(userRow.createdAt),
    updatedAt: new Date(userRow.updatedAt),
    calUserId: userRow.calUserId,
  };
  const session: StoredCalSessionRow = {
    id: sessionRow.id,
    expiresAt: new Date(sessionRow.expiresAt),
    token: sessionRow.token,
    createdAt: new Date(sessionRow.createdAt),
    updatedAt: new Date(sessionRow.updatedAt),
    ipAddress: sessionRow.ipAddress,
    userAgent: sessionRow.userAgent,
    userId: sessionRow.userId,
    calClaims: claims,
    profileContext: profile,
  };
  return { session, user, claims, profile };
}

export function createCalSessionStore({ DB }: D1Environment) {
  async function readFromDatabase(ctx: SessionContext): Promise<StoredCalSession | null> {
    const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
    if (!token) return null;
    // Join users directly so locked accounts immediately read as unauthenticated in one round-trip.
    const raw = await DB.prepare(`
      SELECT
        s.id AS sessionId,
        s.expiresAt AS sessionExpiresAt,
        s.token AS sessionToken,
        s.createdAt AS sessionCreatedAt,
        s.updatedAt AS sessionUpdatedAt,
        s.ipAddress AS sessionIpAddress,
        s.userAgent AS sessionUserAgent,
        s.userId AS sessionUserId,
        s.calClaims AS sessionCalClaims,
        s.profileContext AS sessionProfileContext,
        a.id AS userId,
        a.name AS userName,
        a.email AS userEmail,
        a.emailVerified AS userEmailVerified,
        a.image AS userImage,
        a.createdAt AS userCreatedAt,
        a.updatedAt AS userUpdatedAt,
        a.calUserId AS userCalUserId
      FROM "AuthSession" s
      JOIN "AuthUser" a ON a.id = s.userId
      JOIN users u ON u.id = a.calUserId
      WHERE s.token = ? AND u.locked = 0
    `)
      .bind(token)
      .first();
    if (!raw) return null;
    const row = joinedSessionRowSchema.parse(raw);
    if (new Date(row.sessionExpiresAt).getTime() <= Date.now()) return null;
    return toStoredSession(
      {
        id: row.userId,
        name: row.userName,
        email: row.userEmail,
        emailVerified: row.userEmailVerified,
        image: row.userImage,
        createdAt: row.userCreatedAt,
        updatedAt: row.userUpdatedAt,
        calUserId: row.userCalUserId,
      },
      {
        id: row.sessionId,
        expiresAt: row.sessionExpiresAt,
        token: row.sessionToken,
        createdAt: row.sessionCreatedAt,
        updatedAt: row.sessionUpdatedAt,
        ipAddress: row.sessionIpAddress,
        userAgent: row.sessionUserAgent,
        userId: row.sessionUserId,
        calClaims: row.sessionCalClaims,
        profileContext: row.sessionProfileContext,
      }
    );
  }

  async function read(ctx: SessionContext): Promise<StoredCalSession | null> {
    const cookieName = ctx.context.authCookies.sessionToken.name;
    const rawCookie = ctx.getCookie(cookieName);
    if (!rawCookie) return null;
    const cacheKey = `${cookieName}=${rawCookie}`;
    const cache = getAuthRequestSessionCache();
    const generation = cache?.generation;
    const cached = cache?.storedByCookie.get(cacheKey);
    if (cached) {
      const resolved = await cached;
      return resolved && resolved.session.expiresAt.getTime() > Date.now() ? resolved : null;
    }
    const pending = readFromDatabase(ctx).catch((error) => {
      if (cache && cache.generation === generation && cache.storedByCookie.get(cacheKey) === pending) {
        cache.storedByCookie.delete(cacheKey);
      }
      throw error;
    });
    cache?.storedByCookie.set(cacheKey, pending);
    return pending;
  }

  async function renewChecked(
    ctx: SessionContext,
    input: {
      claims: CalClaims;
      profile: CalProfileContext;
      sessionTimeout?: number;
      expectedUpdatedAt?: Date;
    }
  ): Promise<RenewSessionResult> {
    const current = await readFromDatabase(ctx);
    if (!current || current.claims.id !== input.claims.id) {
      invalidateAuthRequestSessionCache();
      return { status: "invalid" };
    }
    const rawSessionCookie = ctx.getCookie(ctx.context.authCookies.sessionToken.name);
    const rawDontRememberCookie = ctx.getCookie(ctx.context.authCookies.dontRememberToken.name);
    const dontRememberMe = rawDontRememberCookie
      ? Boolean(await ctx.getSignedCookie(ctx.context.authCookies.dontRememberToken.name, ctx.context.secret))
      : false;
    const expectedUpdatedAt = input.expectedUpdatedAt ?? current.session.updatedAt;
    const now = new Date();
    // Strictly advance updatedAt so concurrent same-millisecond updates cannot satisfy the same CAS.
    const nextUpdatedAt = new Date(Math.max(now.getTime(), expectedUpdatedAt.getTime() + 1)).toISOString();
    // Guard against concurrent revoke, expiry, user lock, and stale profile overwrites atomically.
    const updatedRaw = await DB.prepare(`
      UPDATE "AuthSession" SET calClaims=?,profileContext=?,expiresAt=?,updatedAt=?
      WHERE token=? AND userId=? AND expiresAt>? AND updatedAt=?
        AND EXISTS (
          SELECT 1 FROM "AuthUser" a JOIN users u ON u.id = a.calUserId
          WHERE a.id = "AuthSession".userId AND u.id = ? AND u.locked = 0
        )
      RETURNING id,expiresAt,token,createdAt,updatedAt,ipAddress,userAgent,userId,calClaims,profileContext
    `)
      .bind(
        JSON.stringify(input.claims),
        JSON.stringify(input.profile),
        sessionExpiresAt(input.sessionTimeout, now.getTime()).toISOString(),
        nextUpdatedAt,
        current.session.token,
        current.user.id,
        now.toISOString(),
        expectedUpdatedAt.toISOString(),
        input.claims.id
      )
      .first();
    invalidateAuthRequestSessionCache();
    if (updatedRaw) {
      const renewed = toStoredSession(
        {
          id: current.user.id,
          name: current.user.name,
          email: current.user.email,
          emailVerified: current.user.emailVerified,
          image: current.user.image ?? null,
          createdAt: current.user.createdAt.toISOString(),
          updatedAt: current.user.updatedAt.toISOString(),
          calUserId: current.user.calUserId,
        },
        authSessionRowSchema.parse(updatedRaw)
      );
      if (!renewed) return { status: "invalid" };
      // Set the already-verified cookie synchronously so revoke cannot interleave after the D1 commit.
      if (rawSessionCookie) {
        ctx.setCookie(ctx.context.authCookies.sessionToken.name, rawSessionCookie, {
          ...ctx.context.authCookies.sessionToken.attributes,
          maxAge: dontRememberMe ? undefined : ctx.context.sessionConfig.expiresIn,
        });
        if (dontRememberMe && rawDontRememberCookie) {
          ctx.setCookie(
            ctx.context.authCookies.dontRememberToken.name,
            rawDontRememberCookie,
            ctx.context.authCookies.dontRememberToken.attributes
          );
        }
        ctx.context.setNewSession({ session: renewed.session, user: renewed.user });
      }
      return { status: "updated", session: renewed };
    }
    const latest = await readFromDatabase(ctx);
    if (!latest || latest.claims.id !== input.claims.id) return { status: "invalid" };
    return { status: "conflict", session: latest };
  }

  return {
    read,
    readFresh: readFromDatabase,
    renewChecked,
    async issue(
      ctx: SessionContext,
      input: {
        claims: CalClaims;
        profile: CalProfileContext;
        emailVerified: boolean;
        sessionTimeout?: number;
      }
    ) {
      const { claims, profile } = input;
      const nowDate = new Date();
      const now = nowDate.toISOString();
      const expiresAt = sessionExpiresAt(input.sessionTimeout, nowDate.getTime()).toISOString();
      const generatedSessionId = ctx.context.generateId({ model: "session" });
      const sessionId = generatedSessionId !== false ? generatedSessionId : crypto.randomUUID();
      const generatedToken = ctx.context.generateId({ model: "session", size: 32 });
      const sessionToken =
        generatedToken !== false ? generatedToken : crypto.randomUUID().replaceAll("-", "");
      const headers = ctx.headers ?? ctx.request?.headers;
      const ipAddress =
        headers?.get("cf-connecting-ip") ?? headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
      const userAgent = headers?.get("user-agent") ?? "";
      // Reconcile AuthUser and insert AuthSession in one D1 batch so locking or email swaps cannot interleave.
      const mapped = await DB.batch([
        // Temporary non-email values allow stale mirrors to rotate without changing their owners.
        DB.prepare(`
          WITH RECURSIVE stale(id,email) AS (
            SELECT a.id,u.email FROM "AuthUser" a JOIN users u ON u.id=a.calUserId
            WHERE a.email=? AND a.email<>u.email
              AND EXISTS (SELECT 1 FROM users WHERE id=? AND email=? AND locked=0)
            UNION
            SELECT a.id,u.email FROM "AuthUser" a JOIN users u ON u.id=a.calUserId
            JOIN stale s ON a.email=s.email WHERE a.email<>u.email
          )
          UPDATE "AuthUser" SET email=char(0)||id WHERE id IN (SELECT id FROM stale)
        `).bind(claims.email, claims.id, claims.email),
        DB.prepare(`
          UPDATE "AuthUser" SET email=(SELECT email FROM users WHERE id=calUserId)
          WHERE email=char(0)||id
        `),
        DB.prepare(`
          INSERT INTO "AuthUser" (id,name,email,emailVerified,createdAt,updatedAt,calUserId)
          SELECT ?,?,?,?,?,?,id FROM users WHERE id=? AND email=? AND locked=0
          ON CONFLICT(calUserId) DO UPDATE SET
            name=excluded.name,email=excluded.email,emailVerified=excluded.emailVerified,updatedAt=excluded.updatedAt
          RETURNING id,name,email,emailVerified,image,createdAt,updatedAt,calUserId
        `).bind(
          crypto.randomUUID(),
          claims.name ?? "",
          claims.email,
          Number(input.emailVerified),
          now,
          now,
          claims.id,
          claims.email
        ),
        DB.prepare(`
          INSERT INTO "AuthSession" (id,expiresAt,token,createdAt,updatedAt,ipAddress,userAgent,userId,calClaims,profileContext)
          SELECT ?,?,?,?,?,?,?,a.id,?,?
          FROM "AuthUser" a JOIN users u ON u.id=a.calUserId
          WHERE a.calUserId=? AND u.email=? AND u.locked=0
          RETURNING id,expiresAt,token,createdAt,updatedAt,ipAddress,userAgent,userId,calClaims,profileContext
        `).bind(
          sessionId,
          expiresAt,
          sessionToken,
          now,
          now,
          ipAddress,
          userAgent,
          JSON.stringify(claims),
          JSON.stringify(profile),
          claims.id,
          claims.email
        ),
      ]);
      const userRow = authUserRowSchema.optional().parse(mapped[2]?.results[0]);
      const sessionRow = authSessionRowSchema.optional().parse(mapped[3]?.results[0]);
      if (!userRow || !sessionRow)
        throw new ErrorWithCode(ErrorCode.Unauthorized, "Authorized Cal identity no longer exists");
      const created = toStoredSession(userRow, sessionRow);
      if (!created) throw new ErrorWithCode(ErrorCode.InternalServerError, "Cal auth mapping is missing");
      await setSessionCookie(ctx, { session: created.session, user: created.user }, false);
      invalidateAuthRequestSessionCache();
    },
    async renew(
      ctx: SessionContext,
      input: {
        claims: CalClaims;
        profile: CalProfileContext;
        sessionTimeout?: number;
        expectedUpdatedAt?: Date;
      }
    ) {
      const result = await renewChecked(ctx, input);
      return result.status === "invalid" ? null : result.session;
    },
    async revoke(ctx: SessionContext) {
      try {
        const token = await ctx.getSignedCookie(
          ctx.context.authCookies.sessionToken.name,
          ctx.context.secret
        );
        if (token) await ctx.context.internalAdapter.deleteSession(token);
        deleteSessionCookie(ctx);
      } finally {
        invalidateAuthRequestSessionCache();
      }
    },
  };
}
