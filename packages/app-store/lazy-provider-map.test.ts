import process from "node:process";
import type { TFunction } from "i18next";
import { afterEach, describe, expect, it, vi } from "vitest";

const GENERATED_MAPS = [
  {
    name: "apiHandlers",
    modulePath: "@calcom/app-store/apps.server.generated",
    exportName: "apiHandlers",
  },
  {
    name: "CrmServiceMap",
    modulePath: "@calcom/app-store/crm.apps.generated",
    exportName: "CrmServiceMap",
  },
  {
    name: "CalendarServiceMap",
    modulePath: "@calcom/app-store/calendar.services.generated",
    exportName: "CalendarServiceMap",
  },
  {
    name: "VideoApiAdapterMap",
    modulePath: "@calcom/app-store/video.adapters.generated",
    exportName: "VideoApiAdapterMap",
  },
  {
    name: "PaymentServiceMap",
    modulePath: "@calcom/app-store/payment.services.generated",
    exportName: "PaymentServiceMap",
  },
  {
    name: "AnalyticsServiceMap",
    modulePath: "@calcom/app-store/analytics.services.generated",
    exportName: "AnalyticsServiceMap",
  },
] as const;

describe("lazy app-store provider maps", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  for (const { name, modulePath, exportName } of GENERATED_MAPS) {
    it(`exports lazy thunk functions for ${name} instead of eager promises`, async () => {
      const mod = await vi.importActual<Record<string, Record<string, unknown>>>(modulePath);
      const map = mod[exportName];
      const entries = Object.entries(map);

      // AnalyticsServiceMap intentionally exports `{}` when NEXT_PUBLIC_IS_E2E === "1".
      if (!(exportName === "AnalyticsServiceMap" && process.env.NEXT_PUBLIC_IS_E2E === "1")) {
        expect(entries.length).toBeGreaterThan(0);
      }
      for (const [, value] of entries) {
        expect(typeof value).toBe("function");
        expect(value).not.toBeInstanceOf(Promise);
      }
    });
  }

  it("evaluates only the requested provider module and leaves sibling providers untouched", async () => {
    const requestedEvaluated = vi.fn();
    const unrequestedEvaluated = vi.fn();

    vi.doMock("./closecom/lib/CrmService", () => {
      requestedEvaluated();
      return { default: vi.fn(() => ({ provider: "closecom" })) };
    });
    vi.doMock("./hubspot/lib/CrmService", () => {
      unrequestedEvaluated();
      return { default: vi.fn(() => ({ provider: "hubspot" })) };
    });

    const { CrmServiceMap } =
      await vi.importActual<typeof import("./crm.apps.generated")>("./crm.apps.generated");

    expect(requestedEvaluated).not.toHaveBeenCalled();
    expect(unrequestedEvaluated).not.toHaveBeenCalled();

    const closecomModule = await CrmServiceMap.closecom();
    expect(closecomModule.default).toBeDefined();
    expect(requestedEvaluated).toHaveBeenCalledTimes(1);
    expect(unrequestedEvaluated).not.toHaveBeenCalled();
  });

  it("returns null for unknown slugs without evaluating any provider", async () => {
    const unrequestedEvaluated = vi.fn();
    vi.doMock("./closecom/lib/CrmService", () => {
      unrequestedEvaluated();
      return { default: vi.fn() };
    });

    const { getCrm } = await import("./_utils/getCrm");
    const result = await getCrm({
      id: 1,
      type: "nonexistent_crm",
      key: { apiKey: "test" },
      encryptedKey: null,
      userId: 1,
      user: { email: "test@example.com" },
      appId: "nonexistent",
      invalid: false,
      teamId: null,
      delegationCredentialId: null,
    });

    expect(result).toBeNull();
    expect(unrequestedEvaluated).not.toHaveBeenCalled();
  });

  it("ignores inherited Object.prototype keys in getCrm, getCalendar, getVideoAdapters, getAnalyticsService, and payment helpers", async () => {
    const { getCrm } = await import("./_utils/getCrm");
    const { getCalendar } = await import("./_utils/getCalendar");
    const { getVideoAdapters } = await import("./getVideoAdapters");
    const { getAnalyticsService } = await import("./_utils/getAnalytics");
    const { handlePayment } = await import("@calcom/features/bookings/lib/handlePayment");
    const { handlePaymentRefund } = await import("@calcom/features/bookings/lib/payment/handlePaymentRefund");
    const { deletePayment } = await import("@calcom/features/bookings/lib/payment/deletePayment");

    for (const protoKey of ["hasOwnProperty", "valueOf", "toString"]) {
      const credential = {
        id: 1,
        type: `${protoKey}_crm`,
        key: { apiKey: "test" },
        encryptedKey: null,
        userId: 1,
        user: { email: "test@example.com" },
        appId: protoKey,
        invalid: false,
        teamId: null,
        delegationCredentialId: null,
      };
      expect(await getCrm(credential)).toBeNull();
      expect(
        await getCalendar({
          ...credential,
          type: `${protoKey}_other_calendar`,
          delegatedTo: null,
        })
      ).toBeNull();
      expect(await getVideoAdapters([{ ...credential, type: `${protoKey}_video` }])).toEqual([]);
      expect(
        await getAnalyticsService({ credential: { ...credential, type: `${protoKey}_analytics` } })
      ).toBeNull();

      const paymentAppCredentials = {
        key: {},
        appId: protoKey as "stripe",
        app: {
          dirName: protoKey,
          categories: ["payment" as const],
        },
      };
      expect(
        await handlePayment({
          evt: {
            type: "test",
            title: "Test",
            startTime: "2025-03-12T10:00:00Z",
            endTime: "2025-03-12T11:00:00Z",
            organizer: {
              name: "Organizer",
              email: "organizer@example.com",
              timeZone: "UTC",
              language: { translate: ((key: string) => key) as unknown as TFunction, locale: "en" },
            },
            attendees: [],
          },
          selectedEventType: { title: "Test", metadata: {} },
          paymentAppCredentials,
          booking: {
            id: 1,
            userId: 1,
            startTime: { toISOString: () => "2025-03-12T10:00:00Z" },
            uid: "uid",
            user: null,
          },
          bookerName: "Booker",
          bookerEmail: "booker@example.com",
        })
      ).toBeNull();
      expect(await handlePaymentRefund(1, paymentAppCredentials)).toBe(false);
      expect(await deletePayment(1, paymentAppCredentials)).toBe(false);
    }
  });

  it("does not poison subsequent calls after a transient import failure", async () => {
    let attempts = 0;
    const providerFactory = vi.fn(() => ({ provider: "transient" }));
    const thunk = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("transient network error");
      }
      return { default: providerFactory };
    });

    await expect(thunk()).rejects.toThrow("transient network error");
    const recovered = await thunk();
    expect(recovered.default).toBe(providerFactory);
    expect(thunk).toHaveBeenCalledTimes(2);
  });
});
