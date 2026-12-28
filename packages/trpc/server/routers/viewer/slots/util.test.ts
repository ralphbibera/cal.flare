import dayjs from "@calcom/dayjs";
import type {
  GetAvailabilityUser,
  IUserAvailabilityService,
} from "@calcom/features/availability/lib/getUserAvailability";
import { UserAvailabilityService } from "@calcom/features/availability/lib/getUserAvailability";
import type { IRedisService } from "@calcom/features/redis/IRedisService";
import type { SelectedSlot } from "@calcom/features/selectedSlots/repositories/dto/SelectedSlot";
import type { ISelectedSlotRepository } from "@calcom/features/selectedSlots/repositories/ISelectedSlotRepository";
import { BookingDateInPastError, isTimeOutOfBounds } from "@calcom/lib/isOutOfBounds";
import { withWaitUntil } from "@calcom/lib/waitUntil";
import { PeriodType } from "@calcom/prisma/enums";
import type { EventBusyDetails } from "@calcom/types/Calendar";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GetScheduleOptions } from "./types";
import type { IAvailableSlotsService } from "./util";
import { AvailableSlotsService } from "./util";

const { mockGetBusyTimes } = vi.hoisted(() => ({
  mockGetBusyTimes: vi.fn().mockResolvedValue([]),
}));

vi.mock("@calcom/features/di/containers/BusyTimes", () => ({
  getBusyTimesService: () => ({ getBusyTimes: mockGetBusyTimes }),
}));

vi.mock("@calcom/features/watchlist/operations/filter-blocked-hosts.controller", () => ({
  filterBlockedHosts: async <T>(hosts: T[]) => ({ eligibleHosts: hosts, blockedCount: 0 }),
}));

type ReservedSlotsMethod = (args: {
  bookerClientUid: string | undefined;
  usersWithCredentials: NonNullable<GetAvailabilityUser>[];
  eventTypeId: number;
}) => Promise<Array<Omit<SelectedSlot, "releaseAt">>>;

function createSlotTestHarness(options?: {
  bookingLimits?: Record<string, number> | null;
  durationLimits?: Record<string, number> | null;
  limitBookings?: EventBusyDetails[];
}) {
  const scheduleRule = {
    days: [0, 1, 2, 3, 4, 5, 6],
    startTime: new Date("1970-01-01T09:00:00.000Z"),
    endTime: new Date("1970-01-01T12:00:00.000Z"),
    date: null,
  };
  const hostUser: NonNullable<GetAvailabilityUser> = {
    id: 101,
    username: "alice",
    email: "alice@example.com",
    bufferTime: 0,
    timeZone: "UTC",
    availability: [],
    timeFormat: 12,
    defaultScheduleId: 1,
    isPlatformManaged: false,
    schedules: [{ id: 1, timeZone: "UTC", availability: [scheduleRule] }],
    credentials: [],
    allSelectedCalendars: [],
    userLevelSelectedCalendars: [],
    travelSchedules: [],
  };

  const redisSet = vi.fn<IRedisService["set"]>().mockResolvedValue("OK");
  const redisClient: IRedisService = {
    get: vi.fn<IRedisService["get"]>().mockResolvedValue(null),
    set: redisSet,
    expire: vi.fn<IRedisService["expire"]>().mockResolvedValue(0),
    lrange: vi.fn<IRedisService["lrange"]>().mockResolvedValue([]),
    lpush: vi.fn<IRedisService["lpush"]>().mockResolvedValue(0),
    del: vi.fn<IRedisService["del"]>().mockResolvedValue(0),
  };

  const findManyUnexpiredSlots = vi
    .fn<ISelectedSlotRepository["findManyUnexpiredSlots"]>()
    .mockResolvedValue([]);
  const deleteManyExpiredSlots = vi
    .fn<ISelectedSlotRepository["deleteManyExpiredSlots"]>()
    .mockResolvedValue({ count: 0 });
  const selectedSlotRepo: ISelectedSlotRepository = {
    findReservedByOthers: vi.fn<ISelectedSlotRepository["findReservedByOthers"]>().mockResolvedValue(null),
    findManyReservedByOthers: vi
      .fn<ISelectedSlotRepository["findManyReservedByOthers"]>()
      .mockResolvedValue([]),
    findManyUnexpiredSlots,
    deleteManyExpiredSlots,
  };

  const getBusyTimesForLimitChecks = vi.fn().mockResolvedValue(options?.limitBookings ?? []);
  const userAvailabilityService = new UserAvailabilityService({
    eventTypeRepo: { findByIdForUserAvailability: vi.fn().mockResolvedValue(null) },
    oooRepo: { findUserOOODays: vi.fn().mockResolvedValue([]) },
    bookingRepo: { findAcceptedBookingByEventTypeId: vi.fn().mockResolvedValue([]) },
    redisClient,
    holidayRepo: { findUserSettingsSelect: vi.fn().mockResolvedValue(null) },
  } as unknown as IUserAvailabilityService);

  const eventType = {
    id: 1,
    userId: hostUser.id,
    slug: "hourly",
    minimumBookingNotice: 0,
    length: 60,
    offsetStart: 0,
    seatsPerTimeSlot: null,
    timeZone: "UTC",
    slotInterval: 60,
    beforeEventBuffer: 0,
    afterEventBuffer: 0,
    bookingLimits: options?.bookingLimits ?? null,
    durationLimits: options?.durationLimits ?? null,
    schedulingType: null,
    periodType: PeriodType.UNLIMITED,
    periodStartDate: null,
    periodEndDate: null,
    onlyShowFirstAvailableSlot: false,
    showOptimizedSlots: false,
    periodCountCalendarDays: null,
    periodDays: null,
    metadata: {},
    useEventLevelSelectedCalendars: false,
    restrictionScheduleId: null,
    useBookerTimezone: false,
    team: null,
    parent: null,
    schedule: { id: 1, timeZone: "UTC", availability: [scheduleRule] },
    availability: [],
    hosts: [],
    users: [hostUser],
  };

  const service = new AvailableSlotsService({
    oooRepo: { findManyOOO: vi.fn().mockResolvedValue([]) },
    scheduleRepo: { findScheduleByIdForBuildDateRanges: vi.fn().mockResolvedValue(null) },
    selectedSlotRepo,
    userRepo: {
      findUsersByUsername: vi.fn().mockResolvedValue([]),
      findManyUsersForDynamicEventType: vi.fn().mockResolvedValue([]),
    },
    bookingRepo: {
      findAllExistingBookingsForEventTypeBetween: vi.fn().mockResolvedValue([]),
      getTotalBookingDuration: vi.fn().mockResolvedValue(0),
    },
    eventTypeRepo: {
      findForSlots: vi.fn().mockResolvedValue(eventType),
      findFirstEventTypeId: vi.fn().mockResolvedValue({ id: 1 }),
    },
    checkBookingLimitsService: { checkBookingLimit: vi.fn().mockResolvedValue(true) },
    userAvailabilityService,
    busyTimesService: {
      getStartEndDateforLimitCheck: vi.fn((startDate: string, endDate: string) => ({
        limitDateFrom: dayjs.utc(startDate).startOf("day"),
        limitDateTo: dayjs.utc(endDate).endOf("day"),
      })),
      getBusyTimesForLimitChecks,
    },
    redisClient,
    qualifiedHostsService: {
      findQualifiedHostsWithDelegationCredentials: vi.fn().mockResolvedValue({
        qualifiedRRHosts: [],
        allFallbackRRHosts: [],
        fixedHosts: [{ isFixed: true, groupId: null, user: hostUser }],
      }),
    },
    noSlotsNotificationService: { handleNotificationWhenNoSlots: vi.fn().mockResolvedValue(undefined) },
  } as unknown as IAvailableSlotsService);

  const scheduleOptions: GetScheduleOptions = {
    input: {
      eventTypeId: 1,
      startTime: "2026-06-01T00:00:00.000Z",
      endTime: "2026-06-02T23:59:59.999Z",
      timeZone: "UTC",
      isTeamEvent: false,
      orgSlug: null,
    },
  };

  return {
    service,
    hostUser,
    scheduleOptions,
    redisSet,
    findManyUnexpiredSlots,
    deleteManyExpiredSlots,
    getBusyTimesForLimitChecks,
  };
}

describe("BookingDateInPastError handling", () => {
  it("should convert BookingDateInPastError to TRPCError with BAD_REQUEST code", () => {
    const testFilteringLogic = () => {
      const mockSlot = {
        time: "2024-05-20T12:30:00.000Z",
        attendees: 1,
      };
      const mockEventType = { minimumBookingNotice: 0 };
      const isFutureLimitViolationForTheSlot = false;

      let isOutOfBounds = false;
      try {
        isOutOfBounds = isTimeOutOfBounds({
          time: mockSlot.time,
          minimumBookingNotice: mockEventType.minimumBookingNotice,
        });
      } catch (error) {
        if (error instanceof BookingDateInPastError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }

      return !isFutureLimitViolationForTheSlot && !isOutOfBounds;
    };

    expect(() => testFilteringLogic()).toThrow(TRPCError);
    expect(() => testFilteringLogic()).toThrow("Attempting to book a meeting in the past.");
  });
});

describe("AvailableSlotsService background work and limit deduplication", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-31T00:00:00.000Z"));
    mockGetBusyTimes.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("_getReservedSlotsAndCleanupExpired", () => {
    it("returns reserved slots without blocking on deleteManyExpiredSlots when waitUntil is registered", async () => {
      const { service, hostUser, findManyUnexpiredSlots, deleteManyExpiredSlots } = createSlotTestHarness();
      const sameBookerSlot: Omit<SelectedSlot, "releaseAt"> = {
        id: 1,
        eventTypeId: 1,
        userId: hostUser.id,
        slotUtcStartDate: new Date("2026-06-01T09:00:00.000Z"),
        slotUtcEndDate: new Date("2026-06-01T10:00:00.000Z"),
        uid: "current-booker",
        isSeat: false,
      };
      const otherBookerSlot: Omit<SelectedSlot, "releaseAt"> = {
        id: 2,
        eventTypeId: 1,
        userId: hostUser.id,
        slotUtcStartDate: new Date("2026-06-01T10:00:00.000Z"),
        slotUtcEndDate: new Date("2026-06-01T11:00:00.000Z"),
        uid: "other-booker",
        isSeat: false,
      };
      findManyUnexpiredSlots.mockResolvedValue([sameBookerSlot, otherBookerSlot]);

      const cleanupDeferred = Promise.withResolvers<{ count: number }>();
      let cleanupSettled = false;
      deleteManyExpiredSlots.mockImplementation(() =>
        cleanupDeferred.promise.finally(() => {
          cleanupSettled = true;
        })
      );

      const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
      const getReservedSlots = (
        service as unknown as { _getReservedSlotsAndCleanupExpired: ReservedSlotsMethod }
      )._getReservedSlotsAndCleanupExpired.bind(service);

      const reservedSlots = await withWaitUntil(waitUntil, () =>
        getReservedSlots({
          bookerClientUid: "current-booker",
          usersWithCredentials: [hostUser],
          eventTypeId: 1,
        })
      );

      expect(reservedSlots).toEqual([otherBookerSlot]);
      expect(cleanupSettled).toBe(false);
      expect(deleteManyExpiredSlots).toHaveBeenCalledTimes(1);
      expect(waitUntil).toHaveBeenCalledTimes(1);

      cleanupDeferred.reject(new Error("D1 write lock timeout"));
      await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
      expect(cleanupSettled).toBe(true);
    });

    it("awaits deleteManyExpiredSlots when no waitUntil handler is registered", async () => {
      const { service, hostUser, deleteManyExpiredSlots } = createSlotTestHarness();
      const cleanupDeferred = Promise.withResolvers<{ count: number }>();
      deleteManyExpiredSlots.mockReturnValue(cleanupDeferred.promise);

      const getReservedSlots = (
        service as unknown as { _getReservedSlotsAndCleanupExpired: ReservedSlotsMethod }
      )._getReservedSlotsAndCleanupExpired.bind(service);

      let returned = false;
      const promise = getReservedSlots({
        bookerClientUid: "current-booker",
        usersWithCredentials: [hostUser],
        eventTypeId: 1,
      }).then((slots) => {
        returned = true;
        return slots;
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(deleteManyExpiredSlots).toHaveBeenCalledTimes(1);
      expect(returned).toBe(false);

      cleanupDeferred.resolve({ count: 2 });
      await expect(promise).resolves.toEqual([]);
      expect(returned).toBe(true);
    });
  });

  describe("slot cache writes", () => {
    it("registers redisClient.set with waitUntil without blocking getAvailableSlots", async () => {
      const { service, scheduleOptions, redisSet } = createSlotTestHarness();
      const cacheSetDeferred = Promise.withResolvers<"OK">();
      let cacheWriteSettled = false;
      redisSet.mockImplementation(() =>
        cacheSetDeferred.promise.finally(() => {
          cacheWriteSettled = true;
        })
      );

      const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
      const result = await withWaitUntil(waitUntil, () => service.getAvailableSlots(scheduleOptions));

      expect(Object.keys(result.slots)).toEqual(["2026-06-01", "2026-06-02"]);
      expect(cacheWriteSettled).toBe(false);
      expect(redisSet).toHaveBeenCalledTimes(1);
      expect(redisSet).toHaveBeenCalledWith(JSON.stringify(scheduleOptions.input), result, { ttl: 2000 });
      expect(waitUntil).toHaveBeenCalledTimes(2);

      cacheSetDeferred.reject(new Error("Upstash connection aborted"));
      await expect(Promise.all(waitUntil.mock.calls.map(([promise]) => promise))).resolves.toEqual([
        undefined,
        undefined,
      ]);
      expect(cacheWriteSettled).toBe(true);
    });
  });

  describe("limit check deduplication", () => {
    const existingLimitBooking: EventBusyDetails = {
      start: "2026-06-01T09:00:00.000Z",
      end: "2026-06-01T10:00:00.000Z",
      userId: 101,
    };

    it("calls getBusyTimesForLimitChecks once for bookingLimits and blocks the capped day", async () => {
      const { service, scheduleOptions, getBusyTimesForLimitChecks } = createSlotTestHarness({
        bookingLimits: { PER_DAY: 1 },
        limitBookings: [existingLimitBooking],
      });

      const result = await service.getAvailableSlots(scheduleOptions);

      expect(getBusyTimesForLimitChecks).toHaveBeenCalledTimes(1);
      expect(result.slots).toEqual({
        "2026-06-02": [
          { time: "2026-06-02T09:00:00.000Z" },
          { time: "2026-06-02T10:00:00.000Z" },
          { time: "2026-06-02T11:00:00.000Z" },
        ],
      });
    });

    it("calls getBusyTimesForLimitChecks once for durationLimits and blocks the capped day", async () => {
      const { service, scheduleOptions, getBusyTimesForLimitChecks } = createSlotTestHarness({
        durationLimits: { PER_DAY: 60 },
        limitBookings: [existingLimitBooking],
      });

      const result = await service.getAvailableSlots(scheduleOptions);

      expect(getBusyTimesForLimitChecks).toHaveBeenCalledTimes(1);
      expect(result.slots).toEqual({
        "2026-06-02": [
          { time: "2026-06-02T09:00:00.000Z" },
          { time: "2026-06-02T10:00:00.000Z" },
          { time: "2026-06-02T11:00:00.000Z" },
        ],
      });
    });
  });
});
