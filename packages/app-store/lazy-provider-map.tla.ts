type Slug = "none" | "p1" | "p2" | "unknown";
type ReqState = "idle" | "loading" | "done" | "failed" | "miss";
type MapEntry = "thunk" | "cached" | "poisoned";

/**
 * Models Worker module load + concurrent requests invoking lazy app-store
 * provider map entries (`() => import(...)`) instead of eager `import(...)` promises.
 *
 * Scope / omissions:
 * - Models 2 known provider slugs (p1, p2) + 1 unknown slug + 2 concurrent requests (r1, r2).
 * - Transient import failure is capped at 1 failure per slug to keep state space finite.
 * - Real JS module graph caching after first successful evaluation is modeled via `entryState === "cached"`.
 */
let moduleLoaded = false;
const mapEntries: { p1: MapEntry; p2: MapEntry } = { p1: "thunk", p2: "thunk" };
const evaluated = { p1: false, p2: false };
const requested = { p1: false, p2: false };
const transientFailureSeen = { p1: false, p2: false };

let r1State: ReqState = "idle";
let r1Slug: Slug = "none";
let r2State: ReqState = "idle";
let r2Slug: Slug = "none";

const lookupSlug = (slug: "p1" | "p2" | "unknown") => {
  if (slug === "p1" || slug === "p2") {
    return mapEntries[slug];
  }
  return null;
};

export const loadModule = () => {
  if (moduleLoaded) return;
  moduleLoaded = true;
};

export const startRequest = (req: "r1" | "r2", slug: "p1" | "p2" | "unknown") => {
  if (!moduleLoaded) return;
  const currentState = req === "r1" ? r1State : r2State;
  if (currentState === "loading") return;

  const entry = lookupSlug(slug);
  if (entry === null || entry === "poisoned") {
    if (req === "r1") {
      r1Slug = slug;
      r1State = entry === null ? "miss" : "failed";
    } else {
      r2Slug = slug;
      r2State = entry === null ? "miss" : "failed";
    }
    return;
  }

  if (slug === "p1" || slug === "p2") {
    requested[slug] = true;
  }
  if (req === "r1") {
    r1Slug = slug;
    r1State = "loading";
  } else {
    r2Slug = slug;
    r2State = "loading";
  }
};

export const finishLoadOk = (req: "r1" | "r2") => {
  const state = req === "r1" ? r1State : r2State;
  const slug = req === "r1" ? r1Slug : r2Slug;
  if (state !== "loading") return;
  if (slug !== "p1" && slug !== "p2") return;

  evaluated[slug] = true;
  mapEntries[slug] = "cached";

  if (req === "r1") {
    r1State = "done";
  } else {
    r2State = "done";
  }
};

export const finishLoadTransientFail = (req: "r1" | "r2") => {
  const state = req === "r1" ? r1State : r2State;
  const slug = req === "r1" ? r1Slug : r2Slug;
  if (state !== "loading") return;
  if (slug !== "p1" && slug !== "p2") return;
  if (mapEntries[slug] === "cached") return;
  if (transientFailureSeen[slug]) return;

  transientFailureSeen[slug] = true;
  // Thunks are re-invoked per call, so a rejected import does not replace mapEntries[slug] with "poisoned".

  if (req === "r1") {
    r1State = "failed";
  } else {
    r2State = "failed";
  }
};

export const retryFailedRequest = (req: "r1" | "r2") => {
  const state = req === "r1" ? r1State : r2State;
  const slug = req === "r1" ? r1Slug : r2Slug;
  if (state !== "failed") return;
  if (slug !== "p1" && slug !== "p2") return;
  if (lookupSlug(slug) === "poisoned") return;

  if (req === "r1") {
    r1State = "loading";
  } else {
    r2State = "loading";
  }
};

export const zeroEagerEvaluationAtColdStart = () =>
  requested.p1 || requested.p2 || (!evaluated.p1 && !evaluated.p2);

export const onlyRequestedProvidersEvaluated = () =>
  (!evaluated.p1 || requested.p1) && (!evaluated.p2 || requested.p2);

export const noPoisonedFailedImport = () => mapEntries.p1 !== "poisoned" && mapEntries.p2 !== "poisoned";

export const unknownSlugSafe = () =>
  (r1Slug !== "unknown" || r1State === "miss") && (r2Slug !== "unknown" || r2State === "miss");
