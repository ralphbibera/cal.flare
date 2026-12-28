import { createCalRequestAuth } from "@calcom/features/auth/lib/request-auth";
import { setupMiniflareD1 } from "@calcom/testing/lib/d1/setupMiniflareD1";
import { hash } from "bcryptjs";
import { describe, expect } from "vitest";

const d1 = setupMiniflareD1({
  worker: async () => (await import("../../../../apps/web/cloudflare.config")).default.worker,
});

const origin = "https://calflare.test";
const sessionCookie = "__Secure-better-auth.session_token";
const password = "Synthetic-Password-123!";
const userOne = { id: 81, email: "race-one@calflare.test", username: "race-one" };
const userTwo = { id: 82, email: "race-two@calflare.test", username: "race-two" };

let passwordHash: string;

const makeAuth = (DB: typeof d1.db = d1.db) =>
  createCalRequestAuth({
    DB,
    baseURL: origin,
    webappURL: origin,
    NEXTAUTH_SECRET: "synthetic-session-race-test-only-secret-0123456789",
    credentialPolicy: {
      encryptionKey: "5".repeat(32),
      isDevelopment: false,
      isE2E: false,
      rateLimit: "disabled" as const,
    },
  });

function wrapBeforeUpdate(db: typeof d1.db, onBeforeUpdate: () => Promise<void>) {
  let triggered = false;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (query: string) => {
        const stmt = target.prepare(query);
        if (!query.includes('UPDATE "AuthSession"')) return stmt;
        return {
          bind: (...args: unknown[]) => {
            const bound = stmt.bind(...args);
            return {
              first: async () => {
                if (!triggered) {
                  triggered = true;
                  await onBeforeUpdate();
                }
                return bound.first();
              },
              all: () => bound.all(),
              run: () => bound.run(),
              raw: () => bound.raw(),
            };
          },
        };
      };
    },
  });
}

async function signIn(email: string, DB: typeof d1.db = d1.db) {
  const response = await makeAuth(DB).handler(
    new Request(`${origin}/api/auth/sign-in/cal-credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email, password }),
    })
  );
  expect(response.status).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${sessionCookie}=`))
    ?.split(";")[0];
  if (!cookie) throw new Error("Credential sign-in did not issue a session cookie");
  return cookie;
}

const getSession = (cookie: string, DB: typeof d1.db = d1.db) =>
  makeAuth(DB).handler(new Request(`${origin}/api/auth/get-session`, { headers: { cookie } }));

const updateSession = (cookie: string, data: Record<string, unknown>, DB: typeof d1.db = d1.db) =>
  makeAuth(DB).handler(
    new Request(`${origin}/api/auth/cal/update-session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify({ data }),
    })
  );

d1.beforeAll(async () => {
  passwordHash = await hash(password, 12);
}, 60_000);

d1.beforeEach(async () => {
  await d1.db.batch([
    d1.db.prepare('DELETE FROM "AuthSession"'),
    d1.db.prepare('DELETE FROM "AuthUser"'),
    d1.db.prepare('DELETE FROM "UserPassword"'),
    d1.db.prepare("DELETE FROM users"),
    d1.db
      .prepare(
        `INSERT INTO users (id, uuid, email, username, name, emailVerified, identityProvider, locked)
         VALUES (?, 'race-u1', ?, ?, 'Race One', '2026-01-01T00:00:00.000Z', 'CAL', 0)`
      )
      .bind(userOne.id, userOne.email, userOne.username),
    d1.db
      .prepare(
        `INSERT INTO users (id, uuid, email, username, name, emailVerified, identityProvider, locked)
         VALUES (?, 'race-u2', ?, ?, 'Race Two', '2026-01-01T00:00:00.000Z', 'CAL', 0)`
      )
      .bind(userTwo.id, userTwo.email, userTwo.username),
    d1.db.prepare('INSERT INTO "UserPassword" (userId, hash) VALUES (?, ?)').bind(userOne.id, passwordHash),
    d1.db.prepare('INSERT INTO "UserPassword" (userId, hash) VALUES (?, ?)').bind(userTwo.id, passwordHash),
  ]);
});

describe("Cal D1 session concurrency race regressions (#344)", () => {
  d1.it("rejects reads, renewals, and updates for a locked user without extending expiry", async () => {
    const cookie = await signIn(userOne.email);
    const shortExpiry = new Date(Date.now() + 30_000).toISOString();
    await d1.db.prepare('UPDATE "AuthSession" SET expiresAt = ?').bind(shortExpiry).run();
    await d1.db.prepare("UPDATE users SET locked = 1 WHERE id = ?").bind(userOne.id).run();

    const readRes = await getSession(cookie);
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toBeNull();
    expect(
      readRes.headers
        .getSetCookie()
        .some((value) => value.startsWith(`${sessionCookie}=`) && value.includes("Max-Age=0"))
    ).toBe(true);

    expect((await updateSession(cookie, { name: "Blocked" })).status).toBe(401);

    const stored = await d1.db
      .prepare('SELECT expiresAt, calClaims FROM "AuthSession"')
      .first<{ expiresAt: string; calClaims: string }>();
    expect(stored?.expiresAt).toBe(shortExpiry);
    expect(JSON.parse(stored!.calClaims)).toMatchObject({ name: "Race One" });
  });

  d1.it("guards the renewal UPDATE against locking after the initial read", async () => {
    const cookie = await signIn(userOne.email);
    const shortExpiry = new Date(Date.now() + 30_000).toISOString();
    await d1.db.prepare('UPDATE "AuthSession" SET expiresAt = ?').bind(shortExpiry).run();

    let locked = false;
    const lockingDb = wrapBeforeUpdate(d1.db, async () => {
      locked = true;
      await d1.db.prepare("UPDATE users SET locked = 1 WHERE id = ?").bind(userOne.id).run();
    });

    const response = await getSession(cookie, lockingDb);
    expect(locked).toBe(true);
    expect(await response.json()).toBeNull();
    expect(
      (await d1.db.prepare('SELECT expiresAt FROM "AuthSession"').first<{ expiresAt: string }>())?.expiresAt
    ).toBe(shortExpiry);
  });

  d1.it(
    "inserts AuthUser and AuthSession atomically inside one DB.batch and rolls back together",
    async () => {
      let batchCount = 0;
      const batchSpyDb = new Proxy(d1.db, {
        get(target, prop, receiver) {
          if (prop !== "batch") return Reflect.get(target, prop, receiver);
          return async (statements: Parameters<typeof target.batch>[0]) => {
            batchCount += 1;
            expect(statements).toHaveLength(4);
            return target.batch(statements);
          };
        },
      });

      await signIn(userOne.email, batchSpyDb);
      expect(batchCount).toBe(1);

      await d1.db.prepare('DELETE FROM "AuthSession"').run();
      await d1.db.prepare('DELETE FROM "AuthUser"').run();
      await d1.db
        .prepare(
          `CREATE TRIGGER reject_session BEFORE INSERT ON "AuthSession"
         BEGIN SELECT RAISE(ABORT, 'session insert failure'); END`
        )
        .run();
      try {
        const response = await makeAuth().handler(
          new Request(`${origin}/api/auth/sign-in/cal-credentials`, {
            method: "POST",
            headers: { "content-type": "application/json", origin },
            body: JSON.stringify({ email: userOne.email, password }),
          })
        );
        expect(response.status).toBe(500);
        expect((await d1.db.prepare('SELECT id FROM "AuthUser"').all()).results).toEqual([]);
        expect((await d1.db.prepare('SELECT id FROM "AuthSession"').all()).results).toEqual([]);
      } finally {
        await d1.db.exec("DROP TRIGGER reject_session");
      }
    }
  );

  d1.it(
    "prevents concurrent /get-session from clobbering /cal/update-session via monotonic updatedAt CAS",
    async () => {
      const cookie = await signIn(userOne.email);
      const initial = await d1.db
        .prepare('SELECT updatedAt FROM "AuthSession"')
        .first<{ updatedAt: string }>();

      let interleaved = false;
      const racingDb = wrapBeforeUpdate(d1.db, async () => {
        interleaved = true;
        const win = await updateSession(cookie, { name: "Updated Name" });
        expect(win.status).toBe(200);
        expect(await win.json()).toMatchObject({ user: { name: "Updated Name" } });
      });

      const refreshRes = await getSession(cookie, racingDb);
      expect(interleaved).toBe(true);
      expect(refreshRes.status).toBe(200);
      expect(await refreshRes.json()).toMatchObject({ user: { name: "Updated Name" } });
      expect(refreshRes.headers.getSetCookie()).toEqual([]);

      const stored = await d1.db
        .prepare('SELECT updatedAt, calClaims FROM "AuthSession"')
        .first<{ updatedAt: string; calClaims: string }>();
      expect(new Date(stored!.updatedAt).getTime()).toBeGreaterThan(new Date(initial!.updatedAt).getTime());
      expect(JSON.parse(stored!.calClaims)).toMatchObject({ name: "Updated Name" });
    }
  );

  d1.it("retries /cal/update-session once when /get-session wins the CAS first", async () => {
    const cookie = await signIn(userOne.email);

    let interleaved = false;
    const racingDb = wrapBeforeUpdate(d1.db, async () => {
      interleaved = true;
      const refreshWin = await getSession(cookie);
      expect(refreshWin.status).toBe(200);
    });

    const updateRes = await updateSession(cookie, { name: "Retried Name" }, racingDb);
    expect(interleaved).toBe(true);
    expect(updateRes.status).toBe(200);
    expect(await updateRes.json()).toMatchObject({ user: { name: "Retried Name" } });
    const stored = await d1.db.prepare('SELECT calClaims FROM "AuthSession"').first<{ calClaims: string }>();
    expect(JSON.parse(stored!.calClaims)).toMatchObject({ name: "Retried Name" });
  });

  d1.it(
    "does not perform a post-UPDATE SELECT and does not set a cookie when revoked before UPDATE",
    async () => {
      const cookie = await signIn(userOne.email);
      const queries: string[] = [];
      const spyDb = new Proxy(d1.db, {
        get(target, prop, receiver) {
          if (prop !== "prepare") return Reflect.get(target, prop, receiver);
          return (query: string) => {
            queries.push(query.trim().slice(0, 30));
            return target.prepare(query);
          };
        },
      });

      const renewed = await getSession(cookie, spyDb);
      expect(renewed.status).toBe(200);
      expect(renewed.headers.getSetCookie().some((value) => value.startsWith(`${sessionCookie}=`))).toBe(
        true
      );
      const updateIdx = queries.findIndex((q) => q.startsWith('UPDATE "AuthSession"'));
      expect(updateIdx).toBeGreaterThanOrEqual(0);
      expect(queries.slice(updateIdx + 1).some((q) => q.startsWith("SELECT"))).toBe(false);

      let revoked = false;
      const revokingDb = wrapBeforeUpdate(d1.db, async () => {
        revoked = true;
        await d1.db.prepare('DELETE FROM "AuthSession"').run();
      });

      const afterRevoke = await getSession(cookie, revokingDb);
      expect(revoked).toBe(true);
      expect(await afterRevoke.json()).toBeNull();
      expect(
        afterRevoke.headers
          .getSetCookie()
          .every((value) => value.includes("Max-Age=0") || !value.startsWith(`${sessionCookie}=`))
      ).toBe(true);
    }
  );
});
