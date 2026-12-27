/**
 * Formal model for `AvailableSlotsService` (`util.ts`), `reserveSlotHandler`
 * (`reserveSlot.handler.ts`), and `PrismaSelectedSlotRepository` under Cloudflare
 * Workers `ctx.waitUntil` scheduling.
 *
 * Run with:
 *   bunx --bun tla packages/trpc/server/routers/viewer/slots/slots-lifecycle.tla.ts
 *
 * Scope & bounds:
 * - Discrete UTC clock `now` in 0..3 with reservation TTL = 1 (models `MINUTES_TO_BOOK > 0`).
 * - Two bookers (`"alice"`, `"bob"`) sharing one event type and time slot row key
 *   `(userId, slotUtcStartDate, slotUtcEndDate, uid)`.
 * - Two concurrent/interleaved Worker `getSchedule` requests (`0 | 1`) that each read
 *   `findManyUnexpiredSlots` (`releaseAt > currentTimeInUtc`), return immediately, and
 *   schedule `deleteManyExpiredSlots` (`releaseAt < currentTimeInUtc`) and `redisClient.set`
 *   in `ctx.waitUntil`.
 * - Models deferred cleanup execution, deferred cleanup failure/cancellation (caught and
 *   logged), Redis cache write completion/error, and Worker teardown (`workerd` waits for
 *   `waitUntil`-registered tasks and cancels unregistered fire-and-forget tasks).
 * - Leaves out multi-host / multi-slot fan-out (independent per row key) and D1 network retries.
 */

type Booker = "alice" | "bob";
type RequestId = 0 | 1;
type WorkerPhase = "idle" | "responded" | "tornDown";
type RedisWriteState = "idle" | "in_flight" | "completed" | "failed_logged" | "cancelled";

type SlotRow = {
  reservedAt: number;
  releaseAt: number;
};

type WorkerRequest = {
  phase: WorkerPhase;
  cleanupCutoff: number | null;
  redisWrite: RedisWriteState;
  redisRegisteredInWaitUntil: boolean;
};

const BOOKERS: readonly Booker[] = ["alice", "bob"];
const MAX_TIME = 3;
const RESERVATION_TTL = 1;

/**
 * Matches `withSlotsCache` in `util.ts`: `getWaitUntil()?.(cacheWrite)`.
 * Flipping this to `false` models the pre-fix unawaited fire-and-forget `redisClient.set`
 * and produces a counterexample where `teardownWorker` cancels the in-flight Redis write.
 */
const REGISTER_REDIS_WRITE_IN_WAIT_UNTIL = true;

let now = 0;

const slots: { alice: SlotRow | null; bob: SlotRow | null } = {
  alice: null,
  bob: null,
};

const requests: [WorkerRequest, WorkerRequest] = [
  {
    phase: "idle",
    cleanupCutoff: null,
    redisWrite: "idle",
    redisRegisteredInWaitUntil: false,
  },
  {
    phase: "idle",
    cleanupCutoff: null,
    redisWrite: "idle",
    redisRegisteredInWaitUntil: false,
  },
];

let deletedUnexpiredSlot = false;
let deletedFreshlyReReservedSlot = false;
let scheduleHidExpiredSlot = false;
let scheduleMissedUnexpiredSlot = false;

const findManyUnexpiredSlotsForViewer = (viewer: Booker, currentTimeInUtc: number): Booker[] => {
  const reservedByOthers: Booker[] = [];
  for (const booker of BOOKERS) {
    const row = slots[booker];
    if (row !== null && row.releaseAt > currentTimeInUtc && booker !== viewer) {
      reservedByOthers.push(booker);
    }
  }
  return reservedByOthers;
};

const _req0SettledBeforeTeardown = (): boolean =>
  requests[0].phase === "tornDown" &&
  (requests[0].redisWrite === "completed" || requests[0].redisWrite === "failed_logged");

const _req1SettledBeforeTeardown = (): boolean =>
  requests[1].phase === "tornDown" &&
  (requests[1].redisWrite === "completed" || requests[1].redisWrite === "failed_logged");

/**
 * Advances the monotonic UTC clock so active reservations can expire before,
 * during, or after deferred `waitUntil` cleanup.
 */
export const tick = (): void => {
  if (now >= MAX_TIME) return;
  now += 1;
};

/**
 * Models `reserveSlotHandler`: checks `findReservedByOthers` (`releaseAt > now`)
 * and upserts `selectedSlots` with `releaseAt = now + RESERVATION_TTL`.
 */
export const reserveSlot = (booker: Booker): void => {
  const other: Booker = booker === "alice" ? "bob" : "alice";
  const otherRow = slots[other];
  if (otherRow !== null && otherRow.releaseAt > now) return;

  const existing = slots[booker];
  if (existing !== null && existing.reservedAt === now && existing.releaseAt === now + RESERVATION_TTL) {
    return;
  }

  slots[booker] = {
    reservedAt: now,
    releaseAt: now + RESERVATION_TTL,
  };
};

/**
 * Models `getSchedule` cache miss (`withSlotsCache` + `_getReservedSlotsAndCleanupExpired`):
 * 1. Captures `currentTimeInUtc = now`.
 * 2. Reads unexpired rows (`releaseAt > currentTimeInUtc`) and excludes the viewer's own uid.
 * 3. Registers deferred `deleteManyExpiredSlots({ currentTimeInUtc })` with `ctx.waitUntil`.
 * 4. Starts `setSlotsCache` (`redisClient.set`) and registers it with `ctx.waitUntil`
 *    when `REGISTER_REDIS_WRITE_IN_WAIT_UNTIL` is enabled.
 * 5. Returns the HTTP response without awaiting either background task.
 */
export const getSchedule = (reqId: RequestId, viewer: Booker): void => {
  const req = requests[reqId];
  if (req.phase !== "idle") return;

  const currentTimeInUtc = now;
  const reservedByOthers = findManyUnexpiredSlotsForViewer(viewer, currentTimeInUtc);

  for (const booker of BOOKERS) {
    const row = slots[booker];
    if (row === null || booker === viewer) continue;

    const reportedAsReserved = reservedByOthers.includes(booker);
    const isExpired = row.releaseAt <= currentTimeInUtc;

    if (reportedAsReserved && isExpired) {
      scheduleHidExpiredSlot = true;
    }
    if (!reportedAsReserved && !isExpired) {
      scheduleMissedUnexpiredSlot = true;
    }
  }

  req.phase = "responded";
  req.cleanupCutoff = currentTimeInUtc;
  req.redisWrite = "in_flight";
  req.redisRegisteredInWaitUntil = REGISTER_REDIS_WRITE_IN_WAIT_UNTIL;
};

/**
 * Models deferred `slotsRepo.deleteManyExpiredSlots({ eventTypeId, currentTimeInUtc })`
 * executing inside `ctx.waitUntil`, potentially after clock ticks, `reserveSlot` upserts,
 * or another `getSchedule` call.
 *
 * @fair
 */
export const runDeferredCleanup = (reqId: RequestId): void => {
  const req = requests[reqId];
  if (req.cleanupCutoff === null) return;

  const cutoff = req.cleanupCutoff;

  // Models `DELETE FROM SelectedSlots WHERE releaseAt < cutoff`.
  for (const booker of BOOKERS) {
    const row = slots[booker];
    if (row !== null && row.releaseAt < cutoff) {
      if (row.releaseAt > now) {
        deletedUnexpiredSlot = true;
      }
      if (row.reservedAt >= cutoff) {
        deletedFreshlyReReservedSlot = true;
      }
      slots[booker] = null;
    }
  }

  req.cleanupCutoff = null;
};

/**
 * Models deferred `deleteManyExpiredSlots` failing (e.g. D1 error) or being aborted:
 * `_cleanupExpiredSlots` catches and logs the error, leaving expired rows untouched in D1.
 */
export const cancelOrFailDeferredCleanup = (reqId: RequestId): void => {
  const req = requests[reqId];
  if (req.cleanupCutoff === null) return;
  req.cleanupCutoff = null;
};

/**
 * Models `setSlotsCache` (`await redisClient.set(...)`) finishing successfully.
 *
 * @fair
 */
export const completeRedisCacheWrite = (reqId: RequestId): void => {
  const req = requests[reqId];
  if (req.redisWrite !== "in_flight") return;
  req.redisWrite = "completed";
};

/**
 * Models `setSlotsCache` catching and logging an Upstash/Redis error without rejecting `waitUntil`.
 */
export const failRedisCacheWrite = (reqId: RequestId): void => {
  const req = requests[reqId];
  if (req.redisWrite !== "in_flight") return;
  req.redisWrite = "failed_logged";
};

/**
 * Models Cloudflare Workers (`workerd`) request context teardown after the HTTP response
 * has been streamed:
 * - Waits until every `ctx.waitUntil`-registered promise settles.
 * - Immediately cancels any unregistered fire-and-forget I/O still in flight.
 *
 * @fair
 */
export const teardownWorker = (reqId: RequestId): void => {
  const req = requests[reqId];
  if (req.phase !== "responded") return;

  // `workerd` does not tear down while a `waitUntil`-registered task is still pending.
  if (req.cleanupCutoff !== null) return;
  if (req.redisRegisteredInWaitUntil && req.redisWrite === "in_flight") return;

  if (!req.redisRegisteredInWaitUntil && req.redisWrite === "in_flight") {
    req.redisWrite = "cancelled";
  }
  req.phase = "tornDown";
};

// --- Safety Invariants ---

/**
 * Property (1a): Deferred `deleteManyExpiredSlots` never deletes a currently unexpired slot.
 */
export const neverDeletesUnexpiredSlot = (): boolean => !deletedUnexpiredSlot;

/**
 * Property (1b): Deferred `deleteManyExpiredSlots` never deletes a slot reserved or
 * freshly re-reserved at or after the `getSchedule` call that queued the cleanup.
 */
export const neverDeletesFreshlyReReservedSlot = (): boolean => !deletedFreshlyReReservedSlot;

/**
 * Property (2a): `getSchedule` never hides an expired slot as still-reserved,
 * even while expired rows remain in D1 before deferred cleanup completes or after it fails.
 */
export const scheduleNeverHidesExpiredSlot = (): boolean => !scheduleHidExpiredSlot;

/**
 * Property (2b): `getSchedule` never misses an unexpired slot reserved by another booker.
 */
export const scheduleNeverMissesUnexpiredSlot = (): boolean => !scheduleMissedUnexpiredSlot;

/**
 * Property (3a): No `waitUntil`-registered Redis cache write is ever cancelled by Worker teardown.
 */
export const redisCacheWriteNeverCancelled = (): boolean =>
  requests[0].redisWrite !== "cancelled" && requests[1].redisWrite !== "cancelled";

/**
 * Property (3b): Once a Worker request tears down, its Redis cache write has settled
 * (`completed` or `failed_logged`) and is never left in-flight or cancelled.
 */
export const redisCacheWriteSettledBeforeTeardown = (): boolean =>
  requests.every(
    (req) => req.phase !== "tornDown" || req.redisWrite === "completed" || req.redisWrite === "failed_logged"
  );

// --- Liveness Properties ---

/**
 * Property (3c): Every `getSchedule` request with a `waitUntil`-registered Redis cache write
 * eventually settles its cache write and tears down cleanly.
 *
 * @leadsTo _req0SettledBeforeTeardown
 */
export const req0WaitUntilRedisWriteCompletes = (): boolean =>
  requests[0].phase === "responded" && requests[0].redisRegisteredInWaitUntil;

/**
 * Symmetric liveness check for the second concurrent Worker request.
 *
 * @leadsTo _req1SettledBeforeTeardown
 */
export const req1WaitUntilRedisWriteCompletes = (): boolean =>
  requests[1].phase === "responded" && requests[1].redisRegisteredInWaitUntil;
