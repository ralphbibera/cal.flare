/**
 * Formal TLA+ model (checked with `bunx --bun tla -workers 1 packages/prisma/d1-request-proxy.tla.ts`)
 * for the lazy request-scoped PrismaClient proxy in `packages/prisma/index.ts` and
 * `AsyncLocalStorage<D1RequestScope>` in `packages/prisma/d1.ts`.
 *
 * Finite bounds:
 * - 2 concurrent Worker request slots: `rsc` and `ssr` sharing one isolate event loop & AsyncLocalStorage
 * - 2 D1 database bindings: `db1` and `db2`
 * - Up to 1 async yield/resume per request (covers full concurrent `rsc`/`ssr` interleavings)
 * - Up to 1 nested same-DB `withD1Database` re-entry (mirrors `worker/index.ts` -> `withAuthRequestEnvironment`)
 * - Up to 2 non-thenable in-scope proxy accesses per request (1st allocates lazily; 2nd verifies WeakMap reuse)
 * - Bounded `"then"` check and out-of-scope proxy accesses (before, between, and after requests)
 *
 * Omissions:
 * - JavaScript GC eviction of `WeakMap<D1RequestScope, PrismaClient>` entries after request exit
 *   (exited scopes remain unreachable via `AsyncLocalStorage` and stay recorded in `clients` solely to prove
 *   that out-of-scope or later-request accesses never observe or reuse stale clients).
 * - Internal Prisma query compiler / SQLite execution behavior beyond client allocation and binding identity.
 */

type WorkerRequest = "rsc" | "ssr";
type DbBinding = "db1" | "db2";
type RequestPhase = "idle" | "active" | "exited";

interface ActiveScope {
  runner: WorkerRequest;
  scopeId: number;
  db: DbBinding;
}

interface RequestState {
  phase: RequestPhase;
  scopeId: number;
  db: DbBinding | null;
  nestedSameDb: boolean;
  yielded: boolean;
  proxyAccesses: number;
  observedClientId: number;
  observedScopeId: number;
  observedDb: DbBinding | null;
}

interface AllocatedClient {
  id: number;
  ownerRequest: WorkerRequest;
  scopeId: number;
  db: DbBinding;
}

const MAX_ACCESSES_PER_REQUEST = 2;
const MAX_OUT_OF_SCOPE_CHECKS = 2;

const initialRequestState = (): RequestState => ({
  phase: "idle",
  scopeId: 0,
  db: null,
  nestedSameDb: false,
  yielded: false,
  proxyAccesses: 0,
  observedClientId: 0,
  observedScopeId: 0,
  observedDb: null,
});

let moduleLoaded = false;
let allocationsAtModuleLoad = 0;
let nextScopeId = 0;
/** Models `AsyncLocalStorage<D1RequestScope>.getStore()` shared across `rsc` and `ssr` module graphs. */
let alsStore: ActiveScope | null = null;
let requests: Record<WorkerRequest, RequestState> = {
  rsc: initialRequestState(),
  ssr: initialRequestState(),
};
let clients: AllocatedClient[] = [];
let totalAllocations = 0;
let nestedReentryChecked = false;
let thenChecked = false;
let thenAllocations = 0;
let outOfScopeThrows = 0;
let outOfScopeAllocations = 0;
let outOfScopeSilentReuse = false;

const lookupOrAllocateClient = (scope: ActiveScope): AllocatedClient => {
  const existing = clients.find((entry) => entry.scopeId === scope.scopeId);
  if (existing !== undefined) {
    return existing;
  }
  totalAllocations += 1;
  const created: AllocatedClient = {
    id: totalAllocations,
    ownerRequest: scope.runner,
    scopeId: scope.scopeId,
    db: scope.db,
  };
  clients = [...clients, created];
  return created;
};

/**
 * Mirrors the proxy trap dispatch in `packages/prisma/index.ts`:
 * `"then"` short-circuits before `getRequestClient()`; all other accesses read `alsStore`
 * and throw when no request scope is active.
 */
const dispatchProxyTrap = (property: "then" | "query"): AllocatedClient | null => {
  if (property === "then") {
    return null;
  }
  if (alsStore === null) {
    outOfScopeThrows += 1;
    return null;
  }
  return lookupOrAllocateClient(alsStore);
};

/** Action: evaluate `packages/prisma/index.ts` at Worker startup (creates empty `{}` proxy target). */
export const evaluateModule = (): void => {
  if (moduleLoaded) return;
  moduleLoaded = true;
  allocationsAtModuleLoad = totalAllocations;
};

/** Action: Worker request (`rsc` or `ssr`) enters `withD1Database({ DB })`. */
export const enterRequest = (req: WorkerRequest, db: DbBinding): void => {
  if (!moduleLoaded || alsStore !== null) return;
  const state = requests[req];
  if (state.phase !== "idle") return;

  nextScopeId += 1;
  requests = {
    ...requests,
    [req]: {
      ...state,
      phase: "active",
      scopeId: nextScopeId,
      db,
    },
  };
  alsStore = { runner: req, scopeId: nextScopeId, db };
};

/** Action: nested `withD1Database` checks `current.database === env.DB` and reuses the outer scope when matching. */
export const enterNestedSameDb = (db: DbBinding): void => {
  if (!moduleLoaded || alsStore === null || nestedReentryChecked) return;
  if (alsStore.db !== db) return;
  const req = alsStore.runner;
  const state = requests[req];
  if (state.phase !== "active" || state.nestedSameDb) return;

  nestedReentryChecked = true;
  requests = {
    ...requests,
    [req]: {
      ...state,
      nestedSameDb: true,
    },
  };
};

/** Action: exit nested same-DB `withD1Database` call without disturbing the outer scope. */
export const exitNestedSameDb = (): void => {
  if (!moduleLoaded || alsStore === null) return;
  const req = alsStore.runner;
  const state = requests[req];
  if (state.phase !== "active" || !state.nestedSameDb) return;

  requests = {
    ...requests,
    [req]: {
      ...state,
      nestedSameDb: false,
    },
  };
};

/** Action: active request yields at an `await`, leaving no active scope on the isolate call stack. */
export const yieldRequest = (): void => {
  if (!moduleLoaded || alsStore === null) return;
  const req = alsStore.runner;
  const state = requests[req];
  if (state.yielded || state.nestedSameDb) return;

  requests = {
    ...requests,
    [req]: {
      ...state,
      yielded: true,
    },
  };
  alsStore = null;
};

/** Action: a suspended active request resumes its `AsyncLocalStorage` continuation. */
export const resumeRequest = (req: WorkerRequest): void => {
  if (!moduleLoaded || alsStore !== null) return;
  const state = requests[req];
  if (state.phase !== "active" || state.db === null) return;
  alsStore = { runner: req, scopeId: state.scopeId, db: state.db };
};

/** Action: Promise/thenable check (`"then"`) goes through `dispatchProxyTrap("then")` and never allocates. */
export const accessThenable = (): void => {
  if (!moduleLoaded || thenChecked) return;
  const before = totalAllocations;
  dispatchProxyTrap("then");
  thenChecked = true;
  thenAllocations += totalAllocations - before;
};

/** Action: active request accesses a non-thenable property/reflection trap on the lazy `PrismaClient` proxy. */
export const accessProxyInScope = (): void => {
  if (!moduleLoaded || alsStore === null) return;

  const state = requests[alsStore.runner];
  if (state.proxyAccesses >= MAX_ACCESSES_PER_REQUEST) return;
  const client = dispatchProxyTrap("query");
  if (client === null) return;
  requests = {
    ...requests,
    [alsStore.runner]: {
      ...state,
      proxyAccesses: state.proxyAccesses + 1,
      observedClientId: client.id,
      observedScopeId: client.scopeId,
      observedDb: client.db,
    },
  };
};

/** Action: active request finishes and exits `withD1Database`, retiring its `D1RequestScope`. */
export const exitRequest = (): void => {
  if (!moduleLoaded || alsStore === null) return;
  const req = alsStore.runner;
  const state = requests[req];
  if (state.phase !== "active" || state.nestedSameDb) return;

  requests = {
    ...requests,
    [req]: {
      ...state,
      phase: "exited",
    },
  };
  alsStore = null;
};

/** Action: non-thenable proxy access outside any active `D1RequestScope` (before, between, or after requests). */
export const accessProxyOutOfScope = (): void => {
  if (!moduleLoaded || alsStore !== null) return;
  if (outOfScopeThrows >= MAX_OUT_OF_SCOPE_CHECKS) return;

  const before = totalAllocations;
  const client = dispatchProxyTrap("query");
  if (client !== null) {
    outOfScopeSilentReuse = true;
  }
  outOfScopeAllocations += totalAllocations - before;
};

/** Invariant (1): Zero `PrismaClient` allocations occur at module load (or from `"then"` checks). */
export const zeroAllocationsAtModuleLoad = (): boolean => {
  const noInScopeAccessYet = requests.rsc.proxyAccesses === 0 && requests.ssr.proxyAccesses === 0;
  if (allocationsAtModuleLoad !== 0) return false;
  if (thenAllocations !== 0) return false;
  if (noInScopeAccessYet && totalAllocations !== 0) return false;
  return true;
};

/** Invariant (2): At most one `PrismaClient` is allocated per `(requestScope, dbBinding)`. */
export const atMostOneClientPerScopeAndBinding = (): boolean => {
  if (clients.length !== totalAllocations) return false;
  for (let i = 0; i < clients.length; i += 1) {
    for (let j = i + 1; j < clients.length; j += 1) {
      if (clients[i].scopeId === clients[j].scopeId) return false;
    }
  }
  let accessedScopes = 0;
  if (requests.rsc.proxyAccesses > 0) accessedScopes += 1;
  if (requests.ssr.proxyAccesses > 0) accessedScopes += 1;
  return totalAllocations === accessedScopes;
};

/** Invariant (3): Concurrent `rsc`/`ssr` requests never observe another request's client or D1 binding. */
export const noCrossRequestClientOrBindingLeak = (): boolean => {
  const slots: WorkerRequest[] = ["rsc", "ssr"];
  for (const slot of slots) {
    const req = requests[slot];
    if (req.observedClientId === 0) continue;
    if (req.observedScopeId !== req.scopeId) return false;
    if (req.observedDb !== req.db) return false;
    const client = clients.find((entry) => entry.id === req.observedClientId);
    if (client === undefined) return false;
    if (client.ownerRequest !== slot) return false;
    if (client.scopeId !== req.scopeId) return false;
    if (client.db !== req.db) return false;
  }
  if (
    requests.rsc.observedClientId !== 0 &&
    requests.ssr.observedClientId !== 0 &&
    requests.rsc.observedClientId === requests.ssr.observedClientId
  ) {
    return false;
  }
  return true;
};

/** Invariant (4): Out-of-scope access never silently reuses a stale request's client or allocates one. */
export const outOfScopeNeverReusesStaleClient = (): boolean => {
  if (alsStore !== null && requests[alsStore.runner].phase !== "active") return false;
  if (outOfScopeSilentReuse) return false;
  if (outOfScopeAllocations !== 0) return false;
  return true;
};
