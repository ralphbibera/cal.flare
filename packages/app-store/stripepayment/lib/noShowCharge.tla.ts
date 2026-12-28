/**
 * Formal state-machine model for the restored no-show fee charge flow:
 * - packages/trpc/server/routers/viewer/payments/chargeCard.handler.ts
 * - packages/features/bookings/lib/payment/handleNoShowFee.ts
 * - packages/app-store/stripepayment/lib/PaymentService.ts
 *
 * Models two concurrent/retried `chargeCard` requests over two Stripe idempotency keys
 * (`no-show-fee-${paymentId}-0` and `-1`), verifying:
 * - at-most-once Stripe charge across concurrent requests, crashes, and retries
 * - reuse of an earlier succeeded Stripe PaymentIntent when D1 was not yet updated
 * - retry with a fresh idempotency key only after a declined/canceled attempt
 * - email delivery failure never reverts or fails an already-persisted charge
 */

type WorkerId = 0 | 1;
type AttemptKey = 0 | 1;
type SavedKey = -1 | 0 | 1;
type FailedCount = 0 | 1 | 2;
type IntentStatus = "none" | "processing" | "succeeded" | "requires_payment_method" | "canceled";
type CreateOutcome = "processing" | "succeeded" | "requires_payment_method" | "canceled";
type SettledOutcome = "succeeded" | "requires_payment_method" | "canceled";
type WorkerPhase = "idle" | "listed" | "saveDb" | "sendEmail";

let dbSuccess = false;
let dbSavedKey: SavedKey = -1;

let intent0: IntentStatus = "none";
let intent1: IntentStatus = "none";
let stripeSucceededCount = 0;

let phase0: WorkerPhase = "idle";
let sawSucceeded0 = false;
let sawInProgress0 = false;
let failedCount0: FailedCount = 0;
let pendingSaveKey0: SavedKey = -1;

let phase1: WorkerPhase = "idle";
let sawSucceeded1 = false;
let sawInProgress1 = false;
let failedCount1: FailedCount = 0;
let pendingSaveKey1: SavedKey = -1;

let emailFailed = false;
let reportedSuccess = false;

const isFailedStatus = (status: IntentStatus): boolean =>
  status === "requires_payment_method" || status === "canceled";

const getIntent = (key: AttemptKey): IntentStatus => (key === 0 ? intent0 : intent1);

const setIntent = (key: AttemptKey, status: IntentStatus): void => {
  if (key === 0) {
    intent0 = status;
  } else {
    intent1 = status;
  }
};

const clearWorker0 = (): void => {
  phase0 = "idle";
  sawSucceeded0 = false;
  sawInProgress0 = false;
  failedCount0 = 0;
  pendingSaveKey0 = -1;
};

const clearWorker1 = (): void => {
  phase1 = "idle";
  sawSucceeded1 = false;
  sawInProgress1 = false;
  failedCount1 = 0;
  pendingSaveKey1 = -1;
};

export const startAndList = (worker: WorkerId): void => {
  const phase = worker === 0 ? phase0 : phase1;
  if (phase !== "idle") return;
  if (dbSuccess) return;

  const hasSucceeded = intent0 === "succeeded" || intent1 === "succeeded";
  const failedCount: FailedCount = ((isFailedStatus(intent0) ? 1 : 0) +
    (isFailedStatus(intent1) ? 1 : 0)) as FailedCount;
  const totalAttempts = (intent0 !== "none" ? 1 : 0) + (intent1 !== "none" ? 1 : 0);
  const hasInProgress = !hasSucceeded && failedCount !== totalAttempts;

  if (worker === 0) {
    phase0 = "listed";
    sawSucceeded0 = hasSucceeded;
    sawInProgress0 = hasInProgress;
    failedCount0 = failedCount;
    pendingSaveKey0 = -1;
  } else {
    phase1 = "listed";
    sawSucceeded1 = hasSucceeded;
    sawInProgress1 = hasInProgress;
    failedCount1 = failedCount;
    pendingSaveKey1 = -1;
  }
};

export const processListed = (worker: WorkerId, outcome: CreateOutcome, crashAfterStripe: boolean): void => {
  const phase = worker === 0 ? phase0 : phase1;
  if (phase !== "listed") return;

  const sawSucceeded = worker === 0 ? sawSucceeded0 : sawSucceeded1;
  const sawInProgress = worker === 0 ? sawInProgress0 : sawInProgress1;
  const failedCount = worker === 0 ? failedCount0 : failedCount1;

  if (sawSucceeded) {
    const existingKey: AttemptKey = intent0 === "succeeded" ? 0 : 1;
    if (worker === 0) {
      phase0 = "saveDb";
      sawSucceeded0 = false;
      sawInProgress0 = false;
      failedCount0 = 0;
      pendingSaveKey0 = existingKey;
    } else {
      phase1 = "saveDb";
      sawSucceeded1 = false;
      sawInProgress1 = false;
      failedCount1 = 0;
      pendingSaveKey1 = existingKey;
    }
    return;
  }

  if (sawInProgress || failedCount >= 2) {
    if (worker === 0) {
      clearWorker0();
    } else {
      clearWorker1();
    }
    return;
  }

  const key: AttemptKey = failedCount === 0 ? 0 : 1;
  const existing = getIntent(key);

  if (existing === "none") {
    setIntent(key, outcome);
    if (outcome === "succeeded") {
      stripeSucceededCount += 1;
      if (!crashAfterStripe) {
        if (worker === 0) {
          phase0 = "saveDb";
          sawSucceeded0 = false;
          sawInProgress0 = false;
          failedCount0 = 0;
          pendingSaveKey0 = key;
        } else {
          phase1 = "saveDb";
          sawSucceeded1 = false;
          sawInProgress1 = false;
          failedCount1 = 0;
          pendingSaveKey1 = key;
        }
        return;
      }
    }
    if (worker === 0) {
      clearWorker0();
    } else {
      clearWorker1();
    }
    return;
  }

  // Stripe idempotency replay for an already-created key
  if (existing === "succeeded" && !crashAfterStripe) {
    if (worker === 0) {
      phase0 = "saveDb";
      sawSucceeded0 = false;
      sawInProgress0 = false;
      failedCount0 = 0;
      pendingSaveKey0 = key;
    } else {
      phase1 = "saveDb";
      sawSucceeded1 = false;
      sawInProgress1 = false;
      failedCount1 = 0;
      pendingSaveKey1 = key;
    }
    return;
  }

  if (worker === 0) {
    clearWorker0();
  } else {
    clearWorker1();
  }
};

export const stripeProcessingSettles = (key: AttemptKey, finalStatus: SettledOutcome): void => {
  if (getIntent(key) !== "processing") return;
  setIntent(key, finalStatus);
  if (finalStatus === "succeeded") {
    stripeSucceededCount += 1;
  }
};

export const persistDb = (worker: WorkerId, dbWriteSucceeds: boolean): void => {
  const phase = worker === 0 ? phase0 : phase1;
  if (phase !== "saveDb") return;

  const key = worker === 0 ? pendingSaveKey0 : pendingSaveKey1;

  if (dbWriteSucceeds) {
    dbSuccess = true;
    dbSavedKey = key;
    if (worker === 0) {
      phase0 = "sendEmail";
      pendingSaveKey0 = -1;
    } else {
      phase1 = "sendEmail";
      pendingSaveKey1 = -1;
    }
  } else if (worker === 0) {
    clearWorker0();
  } else {
    clearWorker1();
  }
};

export const deliverEmailAndFinish = (worker: WorkerId, emailSucceeds: boolean): void => {
  const phase = worker === 0 ? phase0 : phase1;
  if (phase !== "sendEmail") return;

  if (!emailSucceeds) {
    emailFailed = true;
  }
  reportedSuccess = true;

  if (worker === 0) {
    clearWorker0();
  } else {
    clearWorker1();
  }
};

export const atMostOneStripeCharge = (): boolean => stripeSucceededCount <= 1;

export const stripeCountMatchesIntents = (): boolean =>
  (intent0 === "succeeded" ? 1 : 0) + (intent1 === "succeeded" ? 1 : 0) === stripeSucceededCount;

export const dbSuccessImpliesStripeSucceeded = (): boolean =>
  !dbSuccess ||
  (stripeSucceededCount === 1 &&
    ((dbSavedKey === 0 && intent0 === "succeeded") || (dbSavedKey === 1 && intent1 === "succeeded")));

export const reportedSuccessImpliesPaidAndPersisted = (): boolean =>
  !reportedSuccess || (dbSuccess && stripeSucceededCount === 1);

export const emailFailureDoesNotCorruptCharge = (): boolean =>
  !emailFailed || (dbSuccess && reportedSuccess && stripeSucceededCount === 1);

export const secondAttemptOnlyAfterFirstFailed = (): boolean =>
  intent1 === "none" || intent0 === "requires_payment_method" || intent0 === "canceled";
