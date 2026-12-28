import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withD1Database } from "@calcom/prisma/d1";
import { migrateD1 } from "@calcom/prisma/migrate-d1.mjs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findUserIdByInsensitiveField } from "./findUserIdByInsensitiveField";

describe("findUserIdByInsensitiveField", () => {
  let directory: string;
  let mf: Miniflare;
  let db: Awaited<ReturnType<Miniflare["getD1Database"]>>;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "calflare-auth-insensitive-"));
    const persistTo = join(directory, "state");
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
    await db.batch(
      [
        [1, "Ada@Example.invalid", "GOOGLE", "Provider-İD"],
        [2, "ÉLODIE@example.invalid", "GOOGLE", "other"],
        [3, "a_b@example.invalid", "CAL", null],
        [4, "axb@example.invalid", "SAML", "provider-id"],
        [5, "kelvinK@example.invalid", "CAL", null],
        [6, "cxd@example.invalid", "CAL", null],
        [7, "c_d@example.invalid", "CAL", null],
        [8, "maſs@example.invalid", "CAL", null],
        [9, "i\u0307@example.invalid", "CAL", null],
        [10, "i@example.invalid", "CAL", null],
      ].map(([id, email, identityProvider, identityProviderId]) =>
        db
          .prepare(
            'INSERT INTO "users" ("id", "uuid", "email", "identityProvider", "identityProviderId") VALUES (?, ?, ?, ?, ?)'
          )
          .bind(id, `lookup-${id}`, email, identityProvider, identityProviderId)
      )
    );
  }, 30_000);

  afterAll(async () => {
    await mf?.dispose();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const lookup = (options: Parameters<typeof findUserIdByInsensitiveField>[0]) =>
    withD1Database({ DB: db }, () => findUserIdByInsensitiveField(options));

  it("matches the whole value, not a substring", async () => {
    await expect(lookup({ field: "email", value: "ADA@EXAMPLE.INVALID" })).resolves.toBe(1);
    await expect(lookup({ field: "email", value: "ada@example" })).resolves.toBeNull();
  });

  it("folds non-ASCII characters SQLite LIKE would miss", async () => {
    await expect(lookup({ field: "email", value: "élodie@EXAMPLE.invalid" })).resolves.toBe(2);
    await expect(lookup({ field: "email", value: "KELVINK@example.invalid" })).resolves.toBe(5);
    await expect(lookup({ field: "email", value: "mass@example.invalid" })).resolves.toBeNull();
    await expect(lookup({ field: "email", value: "maſs@example.invalid" })).resolves.toBe(8);
    await expect(lookup({ field: "email", value: "\u0130@example.invalid" })).resolves.toBe(10);
  });

  it("keeps PostgreSQL's treatment of wildcards and escapes, returning the lowest id", async () => {
    await expect(lookup({ field: "email", value: "axb@example.invalid" })).resolves.toBe(4);
    await expect(lookup({ field: "email", value: "a_b@example.invalid" })).resolves.toBe(3);
    await expect(lookup({ field: "email", value: "c_d@example.invalid" })).resolves.toBe(6);
    await expect(lookup({ field: "email", value: "c\\_d@example.invalid" })).resolves.toBe(7);
    await expect(lookup({ field: "email", value: "c%d@example.invalid" })).resolves.toBe(6);
  });

  it("stays within the identity provider and extra where scope", async () => {
    await expect(
      lookup({ where: { identityProvider: "SAML" }, field: "identityProviderId", value: "OTHER" })
    ).resolves.toBeNull();
    await expect(
      lookup({ where: { identityProvider: "GOOGLE" }, field: "identityProviderId", value: "OTHER" })
    ).resolves.toBe(2);
    await expect(
      lookup({ where: { identityProvider: "SAML" }, field: "identityProviderId", value: "PROVIDER-ID" })
    ).resolves.toBe(4);
    await expect(
      lookup({ where: { identityProvider: "GOOGLE" }, field: "identityProviderId", value: "PROVIDER-ID" })
    ).resolves.toBe(1);
    await expect(
      lookup({ where: { id: { not: 6 } }, field: "email", value: "c_d@example.invalid" })
    ).resolves.toBe(7);
  });
});
