import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "bcryptjs";
import { Miniflare } from "miniflare";
import type { NextApiRequest } from "next";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateD1 } from "../../../prisma/migrate-d1.mjs";
import { getCalServerSession, getCalSessionLocale } from "./cal-session-cookie";
import { getLocale } from "./getLocale";
import { getServerSession } from "./getServerSession";
import { createCalRequestAuth } from "./request-auth";
import type { AuthRequestConfiguration } from "./request-context";
import { withAuthRequestEnvironment } from "./request-context";

const origin = "https://calflare.test";
const secret = `synthetic-dual-session-secret-${"x".repeat(32)}`;
const password = "Synthetic-Password-123!";
const email = "dual@calflare.test";
const profileId = 7;
const upId = "prof-owner-org";
const locale = "de";

let root: string;
let mf: Miniflare;
let db: Awaited<ReturnType<Miniflare["getD1Database"]>>;
let passwordHash: string;

function config(): AuthRequestConfiguration {
  return {
    DB: db,
    baseURL: origin,
    webappURL: origin,
    NEXTAUTH_SECRET: secret,
    credentialPolicy: {
      encryptionKey: "3".repeat(32),
      isDevelopment: false,
      isE2E: false,
      rateLimit: "disabled",
    },
  };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "calflare-dual-session-"));
  const persistTo = join(root, "state");
  await migrateD1({ persistTo });
  const { worker } = (await import("../../../../apps/web/cloudflare.config")).default;
  mf = new Miniflare({
    cf: false,
    enableDevRegistry: false,
    telemetry: { enabled: false },
    resourcePersistencePath: join(persistTo, "v3"),
    workers: [
      {
        config: {
          name: worker.name,
          compatibilityDate: worker.compatibilityDate,
          compatibilityFlags: worker.compatibilityFlags,
          env: { DB: worker.env.DB },
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": { type: "esm", contents: "export default {fetch(){return new Response()}}" },
            },
          },
        },
      },
    ],
  });
  db = await mf.getD1Database("DB");
  passwordHash = await hash(password, 12);
}, 120_000);

beforeEach(async () => {
  vi.stubEnv("NEXTAUTH_SECRET", secret);
  vi.stubEnv("NEXTAUTH_URL", origin);
  await db.batch([
    db.prepare('DELETE FROM "AuthSession"'),
    db.prepare('DELETE FROM "AuthUser"'),
    db.prepare('DELETE FROM "Membership"'),
    db.prepare('DELETE FROM "Profile"'),
    db.prepare('DELETE FROM "Team"'),
    db.prepare('DELETE FROM "UserPassword"'),
    db.prepare("DELETE FROM users"),
    db
      .prepare(
        `INSERT INTO users (id, uuid, email, username, name, emailVerified, locale, timeZone, completedOnboarding, role, metadata, avatarUrl)
         VALUES (123, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        "dual-user",
        email,
        "dual",
        "Dual user",
        "2026-01-01T00:00:00.000Z",
        locale,
        "Europe/Paris",
        1,
        "USER",
        '{"sessionTimeout":2}',
        "https://cdn.calflare.test/avatar.png"
      ),
    db.prepare(`INSERT INTO "Team" (id, name, slug, isOrganization) VALUES (42, 'Org', 'org', 1)`),
    db
      .prepare(
        `INSERT INTO "Profile" (id, uid, userId, organizationId, username, updatedAt)
         VALUES (?, ?, 123, 42, ?, ?)`
      )
      .bind(profileId, "owner-org", "dual-org", "2026-01-01T00:00:00.000Z"),
    db.prepare('INSERT INTO "UserPassword" (userId, hash) VALUES (123, ?)').bind(passwordHash),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await mf?.dispose();
  if (root) await rm(root, { recursive: true, force: true });
});

const read = <T>(callback: () => Promise<T>) => withAuthRequestEnvironment(config(), callback);

function request(cookie?: string): NextApiRequest {
  const parsed: Record<string, string> = {};
  for (const part of cookie?.split("; ") ?? []) {
    const index = part.indexOf("=");
    parsed[part.slice(0, index)] = decodeURIComponent(part.slice(index + 1));
  }
  return {
    headers: new Headers(cookie ? { cookie } : {}),
    cookies: parsed,
  } as unknown as NextApiRequest;
}

async function calCookie(targetEmail = email) {
  const auth = createCalRequestAuth(config());
  const response = await auth.handler(
    new Request(`${origin}/api/auth/sign-in/cal-credentials`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email: targetEmail, password }),
    })
  );
  expect(response.status).toBe(200);
  const session = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  expect(session).toBeDefined();
  return session!;
}

describe("Better Auth session readers on migrated D1", () => {
  it("reads a Cal credentials sign-in cookie through getServerSession", async () => {
    const cookie = await calCookie();
    const session = await read(() => getServerSession({ req: request(cookie) }));

    expect(session).toMatchObject({
      hasValidLicense: true,
      profileId,
      upId,
      user: {
        id: 123,
        email,
        username: "dual",
        name: "Dual user",
        locale,
        profile: { id: profileId, upId },
      },
    });
  });

  it("returns null for missing, garbage and tampered cookies", async () => {
    const validCal = await calCookie();
    // The last character of a base64 segment can hold only padding bits, so flipping it may decode to
    // the same bytes; the one before it always carries six data bits.
    const tamper = (cookie: string) => {
      const index = cookie.lastIndexOf(".") - 2;
      const original = cookie[index];
      return `${cookie.slice(0, index)}${original === "A" ? "B" : "A"}${cookie.slice(index + 1)}`;
    };

    for (const cookie of [undefined, "garbage", "not.valid", tamper(validCal)]) {
      await expect(read(() => getServerSession({ req: request(cookie) }))).resolves.toBeNull();
    }

    // Without a bound request environment the Cal reader has no D1 or signing secret.
    await expect(getServerSession({ req: request(validCal) })).resolves.toBeNull();
  });

  it("reads the session locale", async () => {
    const cookie = await calCookie();
    await expect(read(() => getLocale(request(cookie)))).resolves.toBe(locale);
  });

  async function seedPersonalUser(id: number, userEmail: string, userLocale: string) {
    await db.batch([
      db
        .prepare(
          `INSERT INTO users (id, uuid, email, username, name, emailVerified, locale, timeZone, completedOnboarding, role)
         VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', ?, 'UTC', 1, 'USER')`
        )
        .bind(id, `user-${id}`, userEmail, `user${id}`, `User ${id}`, userLocale),
      db.prepare('INSERT INTO "UserPassword" (userId, hash) VALUES (?, ?)').bind(id, passwordHash),
    ]);
  }

  it("reuses request auth and D1 session reads across repeated locale and session lookups in one request", async () => {
    const cookie = await calCookie();
    const statements: string[] = [];
    const trackedDb: typeof db = {
      prepare: (query: string) => {
        statements.push(query);
        return db.prepare(query);
      },
      batch: (queries) => db.batch(queries),
      exec: (query) => db.exec(query),
      dump: () => db.dump(),
      withSession: (constraintOrBookmark) => db.withSession(constraintOrBookmark),
    };
    const requestConfig: AuthRequestConfiguration = { ...config(), DB: trackedDb };

    expect(createCalRequestAuth(requestConfig)).toBe(createCalRequestAuth(requestConfig));
    expect(createCalRequestAuth(config())).not.toBe(createCalRequestAuth(requestConfig));

    await withAuthRequestEnvironment(requestConfig, async () => {
      await expect(getCalSessionLocale(request(cookie))).resolves.toBe(locale);
      const firstSession = await getCalServerSession(request(cookie));
      expect(firstSession).toMatchObject({ user: { id: 123, email }, upId });
      await expect(getLocale(request(cookie))).resolves.toBe(locale);
      await expect(getServerSession({ req: request(cookie) })).resolves.toBe(firstSession);
      await expect(getCalServerSession(request(`theme=dark; ${cookie}`))).resolves.toBe(firstSession);
    });

    expect(statements.filter((sql) => /["`]AuthSession["`]/.test(sql))).toHaveLength(1);
    expect(statements.filter((sql) => /["`]Profile["`]/.test(sql))).toHaveLength(1);
    expect(statements.filter((sql) => /["`]users["`]/.test(sql))).toHaveLength(2);

    await seedPersonalUser(125, "personal@calflare.test", "es");
    const personalCookie = await calCookie("personal@calflare.test");
    statements.length = 0;

    await withAuthRequestEnvironment({ ...config(), DB: trackedDb }, async () => {
      await expect(getCalSessionLocale(request(personalCookie))).resolves.toBe("es");
      await expect(getCalServerSession(request(personalCookie))).resolves.toMatchObject({
        upId: "usr-125",
        user: { id: 125, profile: { id: null, upId: "usr-125" } },
      });
      await expect(getCalServerSession(request(personalCookie))).resolves.toMatchObject({ upId: "usr-125" });
    });

    expect(statements.filter((sql) => /["`]AuthSession["`]/.test(sql))).toHaveLength(1);
    expect(statements.filter((sql) => /["`]users["`]/.test(sql))).toHaveLength(1);
    expect(statements.filter((sql) => /["`]Profile["`]/.test(sql))).toHaveLength(0);
  });

  it("isolates different cookies in one request and isolates separate request scopes", async () => {
    await seedPersonalUser(124, "other@calflare.test", "fr");

    const firstCookie = await calCookie(email);
    const secondCookie = await calCookie("other@calflare.test");
    const sharedConfig = config();

    await withAuthRequestEnvironment(sharedConfig, async () => {
      await expect(getCalSessionLocale(request(firstCookie))).resolves.toBe("de");
      await expect(getCalSessionLocale(request(secondCookie))).resolves.toBe("fr");
      await expect(getCalSessionLocale(request("garbage"))).resolves.toBeNull();
      await expect(getCalServerSession(request(firstCookie))).resolves.toMatchObject({
        user: { id: 123, name: "Dual user" },
      });
      await expect(getCalServerSession(request(secondCookie))).resolves.toMatchObject({
        user: { id: 124, name: "User 124" },
      });
      await expect(getCalServerSession(request(undefined))).resolves.toBeNull();
    });

    await db.prepare("UPDATE users SET name = 'Renamed user' WHERE id = 123").run();

    await withAuthRequestEnvironment(sharedConfig, async () => {
      await expect(getCalServerSession(request(firstCookie))).resolves.toMatchObject({
        user: { id: 123, name: "Renamed user" },
      });
    });
  });

  it("invalidates the per-request session cache on mid-request update, renew, and sign-out mutations", async () => {
    await db
      .prepare(`INSERT INTO "Membership" (userId, teamId, accepted, role) VALUES (123, 42, 1, 'OWNER')`)
      .run();
    const cookie = await calCookie();
    const requestConfig = config();

    await withAuthRequestEnvironment(requestConfig, async () => {
      await expect(getCalSessionLocale(request(cookie))).resolves.toBe("de");
      await expect(getCalServerSession(request(cookie))).resolves.toMatchObject({
        user: { id: 123, locale: "de" },
      });

      const updated = await createCalRequestAuth({ ...requestConfig }).handler(
        new Request(`${origin}/api/auth/cal/update-session`, {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/json" },
          body: JSON.stringify({ data: { locale: "ja", upId: "usr-123", profileId: null } }),
        })
      );
      expect(updated.status).toBe(200);

      await expect(getCalSessionLocale(request(cookie))).resolves.toBe("ja");
      await expect(getCalServerSession(request(cookie))).resolves.toMatchObject({
        upId: "usr-123",
        user: { id: 123 },
      });

      const renewed = await createCalRequestAuth({ ...requestConfig }).handler(
        new Request(`${origin}/api/auth/get-session`, {
          method: "GET",
          headers: { cookie, origin },
        })
      );
      expect(renewed.status).toBe(200);

      await expect(getCalSessionLocale(request(cookie))).resolves.toBe("ja");
      await expect(getCalServerSession(request(cookie))).resolves.toMatchObject({
        user: { id: 123 },
      });

      const signedOut = await createCalRequestAuth({ ...requestConfig }).handler(
        new Request(`${origin}/api/auth/sign-out`, {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/json" },
          body: JSON.stringify({}),
        })
      );
      expect(signedOut.status).toBe(200);

      await expect(getCalSessionLocale(request(cookie))).resolves.toBeNull();
      await expect(getCalServerSession(request(cookie))).resolves.toBeNull();
    });
  });

  it("prevents an in-flight getServerSession from poisoning the cache across a mid-request update", async () => {
    const cookie = await calCookie();
    let releaseFirstRead: (() => void) | undefined;
    let firstReadStarted: (() => void) | undefined;
    const readStarted = new Promise<void>((resolve) => {
      firstReadStarted = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let gated = false;
    const gatedDb: typeof db = {
      prepare: (query: string) => {
        const stmt = db.prepare(query);
        if (!gated && /select[\s\S]*["`]AuthSession["`]/i.test(query)) {
          gated = true;
          const wrap = (bound: ReturnType<typeof db.prepare>): ReturnType<typeof db.prepare> =>
            new Proxy(bound, {
              get(target, prop, receiver) {
                if (prop === "bind") {
                  return (...values: unknown[]) => wrap(target.bind(...values));
                }
                if (prop === "first" || prop === "all" || prop === "raw" || prop === "run") {
                  return async (...args: unknown[]) => {
                    const result = await (target[prop] as (...callArgs: unknown[]) => Promise<unknown>)(
                      ...args
                    );
                    firstReadStarted?.();
                    await readGate;
                    return result;
                  };
                }
                const value = Reflect.get(target, prop, receiver);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
          return wrap(stmt);
        }
        return stmt;
      },
      batch: (queries) => db.batch(queries),
      exec: (query) => db.exec(query),
      dump: () => db.dump(),
      withSession: (constraintOrBookmark) => db.withSession(constraintOrBookmark),
    };
    const requestConfig: AuthRequestConfiguration = { ...config(), DB: gatedDb };

    await withAuthRequestEnvironment(requestConfig, async () => {
      const inFlight = getCalServerSession(request(cookie));
      await readStarted;

      const updated = await createCalRequestAuth({ ...requestConfig }).handler(
        new Request(`${origin}/api/auth/cal/update-session`, {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/json" },
          body: JSON.stringify({ data: { upId: "usr-123", profileId: null, locale: "ja" } }),
        })
      );
      expect(updated.status).toBe(200);

      releaseFirstRead?.();
      await inFlight;

      // Subsequent lookup must observe the updated upId and not a stale projection cached by `inFlight`.
      await expect(getCalServerSession(request(cookie))).resolves.toMatchObject({
        upId: "usr-123",
        user: { id: 123 },
      });
      await expect(getCalSessionLocale(request(cookie))).resolves.toBe("ja");
    });
  });

  it("bypasses stale request cache on get-session when the session was concurrently revoked in D1", async () => {
    const cookie = await calCookie();
    const requestConfig = config();

    await withAuthRequestEnvironment(requestConfig, async () => {
      await expect(getCalSessionLocale(request(cookie))).resolves.toBe("de");
      await expect(getCalServerSession(request(cookie))).resolves.toMatchObject({
        user: { id: 123 },
      });

      // Another Worker revokes the session directly in D1.
      await db.prepare('DELETE FROM "AuthSession"').run();

      const refreshed = await createCalRequestAuth({ ...requestConfig }).handler(
        new Request(`${origin}/api/auth/get-session`, {
          method: "GET",
          headers: { cookie, origin },
        })
      );
      expect(refreshed.status).toBe(200);
      expect(await refreshed.json()).toBeNull();

      // The failed refresh invalidated this request's stale session cache.
      await expect(getCalSessionLocale(request(cookie))).resolves.toBeNull();
      await expect(getCalServerSession(request(cookie))).resolves.toBeNull();
    });
  });
});
