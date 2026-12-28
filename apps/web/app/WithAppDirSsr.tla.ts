type SlotId = "r1_ut_a" | "r1_ut_b" | "r1_u_a" | "r2_ut_a";
type SlotOrNone = SlotId | "none";
type CallerId = "r1m" | "r1p" | "r2m" | "r2p";
type Req1PageTarget = "same_ab" | "same_ba" | "distinct_key" | "distinct_loader";
type SettledOutcome = "props" | "redirect" | "notFound" | "error";
type CacheStatus = "empty" | "pending" | "props" | "redirect" | "notFound";
type CallerState =
  | "idle"
  | "pending"
  | "props"
  | "redirect"
  | "notFound"
  | "error"
  | "done_props"
  | "done_redirect"
  | "done_notFound"
  | "done_error";

// Mirrors canonicalizeQueryRecord sorting entries regardless of key insertion order.
const canonicalizeTarget = (target: Req1PageTarget): SlotId => {
  if (target === "distinct_key") return "r1_ut_b";
  if (target === "distinct_loader") return "r1_u_a";

  let firstKey: "month" | "user";
  let firstVal: string;
  let secondKey: "month" | "user";
  let secondVal: string;

  if (target === "same_ab") {
    firstKey = "month";
    firstVal = "2026-12";
    secondKey = "user";
    secondVal = "alice";
  } else {
    firstKey = "user";
    firstVal = "alice";
    secondKey = "month";
    secondVal = "2026-12";
  }

  let canonicalUser: string;
  if (firstKey < secondKey) {
    canonicalUser = secondVal;
  } else {
    canonicalUser = firstVal;
  }

  if (canonicalUser === "alice") return "r1_ut_a";
  return "r1_ut_b";
};

const requestOfSlot = (slot: SlotId): "req1" | "req2" => {
  if (slot === "r2_ut_a") return "req2";
  return "req1";
};

const requestOfCaller = (caller: CallerId): "req1" | "req2" => {
  if (caller === "r2m" || caller === "r2p") return "req2";
  return "req1";
};

// Per-(D1RequestScope, loader, canonicalKey) cache entries.
// Primitive top-level `let`s compile to native TLA+ state variables without JS heap copies.
let cache_r1_ut_a: CacheStatus = "empty";
let cache_r1_ut_b: CacheStatus = "empty";
let cache_r1_u_a: CacheStatus = "empty";
let cache_r2_ut_a: CacheStatus = "empty";

let exec_r1_ut_a = 0;
let exec_r1_ut_b = 0;
let exec_r1_u_a = 0;
let exec_r2_ut_a = 0;

let err_r1_ut_a = 0;
let err_r1_ut_b = 0;
let err_r1_u_a = 0;
let err_r2_ut_a = 0;

let settled_r1_ut_a = false;
let settled_r1_ut_b = false;
let settled_r1_u_a = false;
let settled_r2_ut_a = false;

// Caller states: req1 generateMetadata (r1m), req1 ServerPage (r1p),
// req2 generateMetadata (r2m), req2 ServerPage (r2p).
let state_r1m: CallerState = "idle";
let state_r1p: CallerState = "idle";
let state_r2m: CallerState = "idle";
let state_r2p: CallerState = "idle";

let reqSlot_r1m: SlotOrNone = "none";
let reqSlot_r1p: SlotOrNone = "none";
let reqSlot_r2m: SlotOrNone = "none";
let reqSlot_r2p: SlotOrNone = "none";

let attSlot_r1m: SlotOrNone = "none";
let attSlot_r1p: SlotOrNone = "none";
let attSlot_r2m: SlotOrNone = "none";
let attSlot_r2p: SlotOrNone = "none";

let epoch_r1m = 0;
let epoch_r1p = 0;
let epoch_r2m = 0;
let epoch_r2p = 0;

let reexecutedAfterNonErrorSettle = false;
let nonErrorCacheOverwrite = false;

const getCache = (slot: SlotId): CacheStatus => {
  if (slot === "r1_ut_a") return cache_r1_ut_a;
  if (slot === "r1_ut_b") return cache_r1_ut_b;
  if (slot === "r1_u_a") return cache_r1_u_a;
  return cache_r2_ut_a;
};

const setCache = (slot: SlotId, value: CacheStatus): void => {
  if (slot === "r1_ut_a") cache_r1_ut_a = value;
  else if (slot === "r1_ut_b") cache_r1_ut_b = value;
  else if (slot === "r1_u_a") cache_r1_u_a = value;
  else cache_r2_ut_a = value;
};

const getExec = (slot: SlotId): number => {
  if (slot === "r1_ut_a") return exec_r1_ut_a;
  if (slot === "r1_ut_b") return exec_r1_ut_b;
  if (slot === "r1_u_a") return exec_r1_u_a;
  return exec_r2_ut_a;
};

const bumpExec = (slot: SlotId): number => {
  if (slot === "r1_ut_a") {
    exec_r1_ut_a += 1;
    return exec_r1_ut_a;
  }
  if (slot === "r1_ut_b") {
    exec_r1_ut_b += 1;
    return exec_r1_ut_b;
  }
  if (slot === "r1_u_a") {
    exec_r1_u_a += 1;
    return exec_r1_u_a;
  }
  exec_r2_ut_a += 1;
  return exec_r2_ut_a;
};

const bumpErr = (slot: SlotId): void => {
  if (slot === "r1_ut_a") err_r1_ut_a += 1;
  else if (slot === "r1_ut_b") err_r1_ut_b += 1;
  else if (slot === "r1_u_a") err_r1_u_a += 1;
  else err_r2_ut_a += 1;
};

const isSettledNonError = (slot: SlotId): boolean => {
  if (slot === "r1_ut_a") return settled_r1_ut_a;
  if (slot === "r1_ut_b") return settled_r1_ut_b;
  if (slot === "r1_u_a") return settled_r1_u_a;
  return settled_r2_ut_a;
};

const markSettledNonError = (slot: SlotId): void => {
  if (slot === "r1_ut_a") settled_r1_ut_a = true;
  else if (slot === "r1_ut_b") settled_r1_ut_b = true;
  else if (slot === "r1_u_a") settled_r1_u_a = true;
  else settled_r2_ut_a = true;
};

const startCallerOnSlot = (caller: CallerId, requestedSlot: SlotId): void => {
  let current: CallerState;
  if (caller === "r1m") current = state_r1m;
  else if (caller === "r1p") current = state_r1p;
  else if (caller === "r2m") current = state_r2m;
  else current = state_r2p;

  if (current !== "idle") return;

  const status = getCache(requestedSlot);
  let nextCallerState: CallerState;
  let attachedEpoch: number;

  if (status === "empty") {
    if (isSettledNonError(requestedSlot)) {
      reexecutedAfterNonErrorSettle = true;
    }
    setCache(requestedSlot, "pending");
    attachedEpoch = bumpExec(requestedSlot);
    nextCallerState = "pending";
  } else if (status === "pending") {
    attachedEpoch = getExec(requestedSlot);
    nextCallerState = "pending";
  } else {
    attachedEpoch = getExec(requestedSlot);
    nextCallerState = status;
  }

  if (caller === "r1m") {
    state_r1m = nextCallerState;
    reqSlot_r1m = requestedSlot;
    attSlot_r1m = requestedSlot;
    epoch_r1m = attachedEpoch;
  } else if (caller === "r1p") {
    state_r1p = nextCallerState;
    reqSlot_r1p = requestedSlot;
    attSlot_r1p = requestedSlot;
    epoch_r1p = attachedEpoch;
  } else if (caller === "r2m") {
    state_r2m = nextCallerState;
    reqSlot_r2m = requestedSlot;
    attSlot_r2m = requestedSlot;
    epoch_r2m = attachedEpoch;
  } else {
    state_r2p = nextCallerState;
    reqSlot_r2p = requestedSlot;
    attSlot_r2p = requestedSlot;
    epoch_r2p = attachedEpoch;
  }
};

const nextDoneState = (state: CallerState): CallerState | null => {
  if (state === "props") return "done_props";
  if (state === "redirect") return "done_redirect";
  if (state === "notFound") return "done_notFound";
  if (state === "error") return "done_error";
  return null;
};

const callerInvariantsHold = (caller: CallerId, reqSlot: SlotOrNone, attSlot: SlotOrNone): boolean => {
  if (attSlot === "none") return true;
  if (requestOfSlot(attSlot) !== requestOfCaller(caller)) return false;
  if (reqSlot !== attSlot) return false;
  return true;
};

// Action 1: req1 generateMetadata invokes withAppDirSsr(userType)({ user: "alice", month: "2026-12" }).
export const startReq1Metadata = (): void => {
  startCallerOnSlot("r1m", "r1_ut_a");
};

// Action 2: req1 ServerPage invokes withAppDirSsr with same key (ab/ba param order),
// distinct (params, searchParams), or distinct loader within the same D1RequestScope.
export const startReq1Page = (target: Req1PageTarget): void => {
  startCallerOnSlot("r1p", canonicalizeTarget(target));
};

// Action 3: req2 generateMetadata / ServerPage invokes withAppDirSsr(userType)({ user: "alice", month: "2026-12" })
// in a separate concurrent D1RequestScope.
export const startReq2 = (caller: "r2m" | "r2p"): void => {
  startCallerOnSlot(caller, "r2_ut_a");
};

// Action 4: An in-flight resolveSsrOutcome promise settles with props, redirect, notFound, or thrown error.
// On error, the .catch guard evicts the slot before awaiting callers resume.
export const settleSlot = (slot: SlotId, outcome: SettledOutcome): void => {
  if (getCache(slot) !== "pending") return;

  if (isSettledNonError(slot)) {
    nonErrorCacheOverwrite = true;
  }

  const currentEpoch = getExec(slot);

  if (outcome === "error") {
    bumpErr(slot);
    setCache(slot, "empty");
  } else {
    markSettledNonError(slot);
    setCache(slot, outcome);
  }

  if (state_r1m === "pending" && attSlot_r1m === slot && epoch_r1m === currentEpoch) {
    state_r1m = outcome;
  }
  if (state_r1p === "pending" && attSlot_r1p === slot && epoch_r1p === currentEpoch) {
    state_r1p = outcome;
  }
  if (state_r2m === "pending" && attSlot_r2m === slot && epoch_r2m === currentEpoch) {
    state_r2m = outcome;
  }
  if (state_r2p === "pending" && attSlot_r2p === slot && epoch_r2p === currentEpoch) {
    state_r2p = outcome;
  }
};

// Action 5: An awaiting caller resumes from `await pending` and executes applySsrOutcome.
export const completeCall = (caller: CallerId): void => {
  if (caller === "r1m") {
    const done = nextDoneState(state_r1m);
    if (done === null) return;
    state_r1m = done;
  } else if (caller === "r1p") {
    const done = nextDoneState(state_r1p);
    if (done === null) return;
    state_r1p = done;
  } else if (caller === "r2m") {
    const done = nextDoneState(state_r2m);
    if (done === null) return;
    state_r2m = done;
  } else {
    const done = nextDoneState(state_r2p);
    if (done === null) return;
    state_r2p = done;
  }
};

// Invariant 1: Single getServerSideProps execution per (request, loader, key) unless evicted by error,
// and never re-executed once settled with props, redirect, or notFound.
export const singleExecutionPerRequestLoaderKey = (): boolean => {
  if (reexecutedAfterNonErrorSettle || nonErrorCacheOverwrite) return false;
  if (exec_r1_ut_a > 1 + err_r1_ut_a || (err_r1_ut_a === 0 && exec_r1_ut_a > 1)) return false;
  if (exec_r1_ut_b > 1 + err_r1_ut_b || (err_r1_ut_b === 0 && exec_r1_ut_b > 1)) return false;
  if (exec_r1_u_a > 1 + err_r1_u_a || (err_r1_u_a === 0 && exec_r1_u_a > 1)) return false;
  if (exec_r2_ut_a > 1 + err_r2_ut_a || (err_r2_ut_a === 0 && exec_r2_ut_a > 1)) return false;
  return true;
};

// Invariant 2: Zero cross-request cache leakage — every caller only attaches to an execution
// inside its own D1RequestScope.
export const zeroCrossRequestCacheLeakage = (): boolean => {
  if (attSlot_r1m !== "none" && requestOfSlot(attSlot_r1m) !== "req1") return false;
  if (attSlot_r1p !== "none" && requestOfSlot(attSlot_r1p) !== "req1") return false;
  if (attSlot_r2m !== "none" && requestOfSlot(attSlot_r2m) !== "req2") return false;
  if (attSlot_r2p !== "none" && requestOfSlot(attSlot_r2p) !== "req2") return false;
  return true;
};

// Invariant 3: Distinct (loader, key) tuples never collide within or across requests.
export const distinctKeysAndLoadersNeverCollide = (): boolean => {
  if (!callerInvariantsHold("r1m", reqSlot_r1m, attSlot_r1m)) return false;
  if (!callerInvariantsHold("r1p", reqSlot_r1p, attSlot_r1p)) return false;
  if (!callerInvariantsHold("r2m", reqSlot_r2m, attSlot_r2m)) return false;
  if (!callerInvariantsHold("r2p", reqSlot_r2p, attSlot_r2p)) return false;
  return true;
};

// Invariant 4: redirect, notFound, props, and errors propagate accurately without poisoning
// subsequent or unrelated calls (settled non-error slots stay cached; failed runs never remain cached).
export const outcomesPropagateWithoutPoisoning = (): boolean => {
  if (settled_r1_ut_a && (cache_r1_ut_a === "empty" || cache_r1_ut_a === "pending")) return false;
  if (settled_r1_ut_b && (cache_r1_ut_b === "empty" || cache_r1_ut_b === "pending")) return false;
  if (settled_r1_u_a && (cache_r1_u_a === "empty" || cache_r1_u_a === "pending")) return false;
  if (settled_r2_ut_a && (cache_r2_ut_a === "empty" || cache_r2_ut_a === "pending")) return false;

  // Every completed caller on a settled non-error slot must have observed that exact outcome
  // (redirect -> done_redirect, notFound -> done_notFound, props -> done_props) unless it ran
  // on an earlier evicted error epoch.
  const checkCallerMatchesCache = (
    callerState: CallerState,
    attSlot: SlotOrNone,
    callerEpoch: number
  ): boolean => {
    if (attSlot === "none" || callerEpoch !== getExec(attSlot)) return true;
    const cached = getCache(attSlot);
    if (callerState === "done_props" && cached !== "props") return false;
    if (callerState === "done_redirect" && cached !== "redirect") return false;
    if (callerState === "done_notFound" && cached !== "notFound") return false;
    return true;
  };

  if (!checkCallerMatchesCache(state_r1m, attSlot_r1m, epoch_r1m)) return false;
  if (!checkCallerMatchesCache(state_r1p, attSlot_r1p, epoch_r1p)) return false;
  if (!checkCallerMatchesCache(state_r2m, attSlot_r2m, epoch_r2m)) return false;
  if (!checkCallerMatchesCache(state_r2p, attSlot_r2p, epoch_r2p)) return false;

  // Callers sharing the same (request, loader, key, epoch) must observe identical outcomes
  // (including both observing redirect/notFound/error when deduplicated).
  const isDone = (s: CallerState): boolean =>
    s === "done_props" || s === "done_redirect" || s === "done_notFound" || s === "done_error";

  if (
    isDone(state_r1m) &&
    isDone(state_r1p) &&
    attSlot_r1m === attSlot_r1p &&
    epoch_r1m === epoch_r1p &&
    state_r1m !== state_r1p
  ) {
    return false;
  }
  if (
    isDone(state_r2m) &&
    isDone(state_r2p) &&
    attSlot_r2m === attSlot_r2p &&
    epoch_r2m === epoch_r2p &&
    state_r2m !== state_r2p
  ) {
    return false;
  }

  return true;
};
