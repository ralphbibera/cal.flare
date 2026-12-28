import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "./client";
import { withD1Database } from "./d1";
import { BookingStatus } from "./enums";
import defaultPrisma, { customPrisma, prisma, readonlyPrisma } from "./index";
import { migrateD1 } from "./migrate-d1.mts";

describe("request-bound Prisma D1 client", () => {
  let root: string;
  const runtimes: Miniflare[] = [];
  const databases: Awaited<ReturnType<Miniflare["getD1Database"]>>[] = [];
  const request = <T>(callback: () => T, index = 0) => withD1Database({ DB: databases[index] }, callback);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "prisma-d1-client-"));
    const first = join(root, "first");
    const second = join(root, "second");
    expect(await migrateD1({ persistTo: first })).toMatchObject({ applied: 6, total: 6 });
    await cp(first, second, { recursive: true });
    const { worker } = (await import("../../apps/web/cloudflare.config")).default;
    for (const [index, state] of [first, second].entries()) {
      const runtime = new Miniflare({
        cf: false,
        enableDevRegistry: false,
        telemetry: { enabled: false },
        resourcePersistencePath: join(state, "v3"),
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
      runtimes.push(runtime);
      const db = await runtime.getD1Database("DB");
      databases.push(db);
      await db
        .prepare("INSERT INTO users (id, uuid, email, username) VALUES (1, ?, ?, ?)")
        .bind(`owner-${index}`, `owner-${index}@example.com`, `owner-${index}`)
        .run();
    }
  }, 120_000);

  afterAll(async () => {
    for (const runtime of runtimes) await runtime.dispose();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("imports without bindings and rejects queries or connection overrides outside its contract", () => {
    expect(() => prisma.user.findMany()).toThrow("D1 request binding is required");
    expect(() => customPrisma({ datasourceUrl: "file:other.db" })).toThrow("request D1 binding");
    expect(() => customPrisma({ datasources: { db: { url: "file:other.db" } } })).toThrow(
      "request D1 binding"
    );
    expect(() => Reflect.has(prisma, "user")).toThrow("D1 request binding is required");
    expect(() => Object.keys(prisma)).toThrow("D1 request binding is required");
    expect(() => Object.getOwnPropertyDescriptor(prisma, "user")).toThrow("D1 request binding is required");
    expect(() => Reflect.set(prisma, "user", null)).toThrow("D1 request binding is required");
    expect(() => Reflect.deleteProperty(prisma, "user")).toThrow("D1 request binding is required");
    expect(() => Reflect.defineProperty(prisma, "user", { value: null, configurable: true })).toThrow(
      "D1 request binding is required"
    );
  });

  it("defers PrismaClient allocation until a non-thenable property is accessed inside a request scope", async () => {
    let instantiations = 0;
    vi.resetModules();
    vi.doMock("./generated/prisma/client", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./generated/prisma/client")>();
      return {
        ...actual,
        PrismaClient: new Proxy(actual.PrismaClient, {
          construct(target, args, newTarget) {
            instantiations += 1;
            return Reflect.construct(target, args, newTarget);
          },
        }),
      };
    });

    try {
      const freshModule = await import("./index");
      expect(instantiations).toBe(0);

      const scopedClient = freshModule.customPrisma({ errorFormat: "minimal" });
      expect(instantiations).toBe(0);

      expect(Reflect.get(scopedClient, "then")).toBeUndefined();
      expect("then" in scopedClient).toBe(false);
      expect(Object.getOwnPropertyDescriptor(scopedClient, "then")).toBeUndefined();
      expect(Object.getPrototypeOf(scopedClient)).toBe(Object.prototype);
      const resolvedOutside = await Promise.resolve(scopedClient);
      expect(resolvedOutside === scopedClient).toBe(true);
      expect(instantiations).toBe(0);

      await request(async () => {
        const resolvedInside = await Promise.resolve(scopedClient);
        expect(resolvedInside === scopedClient).toBe(true);
        expect(instantiations).toBe(0);

        const firstEmail = (await scopedClient.user.findUniqueOrThrow({ where: { id: 1 } })).email;
        expect(firstEmail).toBe("owner-0@example.com");
        expect(instantiations).toBe(1);

        // Repeated accesses and nested same-DB bindings within the same request scope reuse one client.
        expect(await scopedClient.user.count()).toBeGreaterThanOrEqual(1);
        await request(async () => {
          expect((await scopedClient.user.findUniqueOrThrow({ where: { id: 1 } })).email).toBe(
            "owner-0@example.com"
          );
        }, 0);
        expect(instantiations).toBe(1);
      }, 0);

      // Exiting the request scope must reject out-of-scope access instead of reusing the prior client.
      expect(() => scopedClient.user.findMany()).toThrow("D1 request binding is required");
      expect(() => Reflect.has(scopedClient, "user")).toThrow("D1 request binding is required");
      expect(instantiations).toBe(1);

      // A separate request scope for the same D1 binding allocates its own request-bound client lazily.
      await request(async () => {
        expect(instantiations).toBe(1);
        expect((await scopedClient.user.findUniqueOrThrow({ where: { id: 1 } })).email).toBe(
          "owner-0@example.com"
        );
        expect(instantiations).toBe(2);
      }, 0);

      // Another D1 binding in its own request scope is likewise isolated and lazy.
      await request(async () => {
        expect(instantiations).toBe(2);
        expect((await scopedClient.user.findUniqueOrThrow({ where: { id: 1 } })).email).toBe(
          "owner-1@example.com"
        );
        expect(instantiations).toBe(3);
      }, 1);
    } finally {
      vi.doUnmock("./generated/prisma/client");
      vi.resetModules();
    }
  });

  it("supports Proxy reflection traps against the active request client without invariant errors", () => {
    request(() => {
      expect("user" in prisma).toBe(true);
      expect("$queryRaw" in prisma).toBe(true);
      expect("then" in prisma).toBe(false);
      expect("nonExistentDelegate" in prisma).toBe(false);
      expect(Object.keys(prisma)).toContain("$connect");
      expect(Reflect.ownKeys(prisma)).toContain("user");
      expect(Object.getOwnPropertyDescriptor(prisma, "user")).toMatchObject({
        configurable: true,
        enumerable: true,
      });
      expect(() => Object.getOwnPropertyDescriptors(prisma)).not.toThrow();
      expect(Object.prototype.toString.call(prisma)).toBe("[object PrismaClient]");

      // Mutating a property through the proxy targets only the active request client, not the shared target.
      const marker = Symbol("request-scoped-marker");
      expect(Reflect.set(prisma, marker, "req-0")).toBe(true);
      expect(Reflect.get(prisma, marker)).toBe("req-0");
      expect(Reflect.deleteProperty(prisma, marker)).toBe(true);
      expect(Reflect.get(prisma, marker)).toBeUndefined();

      // Non-configurable descriptors must be rejected without mutating the active request client.
      const nonConfigurableMarker = Symbol("non-configurable-marker");
      expect(
        Reflect.defineProperty(prisma, nonConfigurableMarker, { value: "blocked", configurable: false })
      ).toBe(false);
      expect(Reflect.has(prisma, nonConfigurableMarker)).toBe(false);
      expect(() =>
        Object.defineProperty(prisma, nonConfigurableMarker, { value: "blocked", configurable: false })
      ).toThrow(TypeError);
      expect(Reflect.has(prisma, nonConfigurableMarker)).toBe(false);
    }, 0);

    const isolatedMarker = Symbol("isolated-marker");
    request(() => {
      expect(Reflect.set(prisma, isolatedMarker, "req-0")).toBe(true);
      expect(Reflect.get(prisma, isolatedMarker)).toBe("req-0");
    }, 0);

    request(() => {
      expect(Reflect.has(prisma, isolatedMarker)).toBe(false);
      expect(Reflect.get(prisma, isolatedMarker)).toBeUndefined();
    }, 1);
  });

  it("isolates overlapping request bindings across awaits for named, default, custom and read-only clients", async () => {
    const custom = customPrisma({ errorFormat: "minimal", omit: { user: { bio: true } } });
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const first = request(async () => {
      const user = await defaultPrisma.user.findUniqueOrThrow({ where: { id: 1 } });
      firstStarted.resolve();
      await secondStarted.promise;
      return [user.email, (await readonlyPrisma.user.findUniqueOrThrow({ where: { id: 1 } })).email];
    });
    const second = request(async () => {
      await firstStarted.promise;
      const user = await custom.user.findUniqueOrThrow({ where: { id: 1 } });
      secondStarted.resolve();
      expect(user).not.toHaveProperty("bio");
      return [user.email, (await prisma.user.findUniqueOrThrow({ where: { id: 1 } })).email];
    }, 1);
    expect(await Promise.all([first, second])).toEqual([
      ["owner-0@example.com", "owner-0@example.com"],
      ["owner-1@example.com", "owner-1@example.com"],
    ]);
  });

  it("retains locked-user, pending-payment and undefined-filter guards", async () =>
    request(async () => {
      await prisma.user.create({ data: { email: "locked@example.com", locked: true } });
      await prisma.team.create({ data: { name: "Pending", pendingPayment: true } });
      expect(await prisma.user.findFirst({ where: { email: "locked@example.com" } })).toBeNull();
      expect(
        await prisma.user.findFirst({ where: { email: "locked@example.com", locked: true } })
      ).not.toBeNull();
      expect(await prisma.team.findFirst({ where: { name: "Pending" } })).toBeNull();
      expect(
        await prisma.team.findFirst({ where: { name: "Pending", pendingPayment: true } })
      ).not.toBeNull();
      await expect(prisma.user.deleteMany({ where: { id: undefined } })).rejects.toThrow(
        'field "id" cannot be undefined'
      );
      await expect(
        prisma.user.updateMany({ where: { id: { in: undefined } }, data: { name: "changed" } })
      ).rejects.toThrow('"in" value for the field "id" cannot be undefined');
      expect(await prisma.user.findUnique({ where: { id: 1 }, select: { name: true } })).toEqual({
        name: null,
      });
    }));

  it("keeps Date precision, ordinary JSON null sentinels, generated defaults and Prisma failures", async () =>
    request(async () => {
      const date = new Date("2026-11-05T12:34:56.789Z");
      const user = await prisma.user.create({
        data: {
          email: "roundtrip@example.com",
          createdDate: date,
          metadata: Prisma.JsonNull,
        },
      });
      expect(user.createdDate).toEqual(date);
      expect(user.uuid).toMatch(/^[0-9a-f-]{36}$/);
      expect(user.metadata).toBeNull();
      expect(
        await databases[0].prepare("SELECT created, metadata FROM users WHERE id = ?").bind(user.id).first()
      ).toEqual({ created: "2026-11-05T12:34:56.789+00:00", metadata: "null" });
      await prisma.user.update({ where: { id: user.id }, data: { metadata: Prisma.DbNull } });
      expect(
        await databases[0].prepare("SELECT metadata FROM users WHERE id = ?").bind(user.id).first()
      ).toEqual({ metadata: null });
      await expect(prisma.user.create({ data: { email: user.email } })).rejects.toMatchObject({
        code: "P2002",
      });
      await expect(
        prisma.user.update({ where: { id: -1 }, data: { name: "missing" } })
      ).rejects.toMatchObject({ code: "P2025" });
    }));

  it("retains booking idempotency creation and cancellation extension effects", async () =>
    request(async () => {
      const data = {
        title: "Extension",
        startTime: new Date("2026-11-05T12:00:00.123Z"),
        endTime: new Date("2026-11-05T12:30:00.123Z"),
        status: BookingStatus.ACCEPTED,
        user: { connect: { id: 1 } },
      };
      const booking = await prisma.booking.create({ data: { ...data, uid: "extension" } });
      expect(booking.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
      await expect(prisma.booking.create({ data: { ...data, uid: "duplicate" } })).rejects.toMatchObject({
        code: "P2002",
      });
      expect(
        await prisma.booking.update({ where: { id: booking.id }, data: { status: BookingStatus.CANCELLED } })
      ).toMatchObject({ idempotencyKey: null });
    }));
});
