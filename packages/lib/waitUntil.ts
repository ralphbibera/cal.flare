import { AsyncLocalStorage } from "node:async_hooks";

type WaitUntil = (promise: Promise<unknown>) => void;

const storageKey = Symbol.for("calflare.request.wait-until-storage");
const shared = globalThis as typeof globalThis & {
  [storageKey]?: AsyncLocalStorage<WaitUntil>;
};
// Vinext evaluates the Worker entry, RSC, and Pages/SSR handlers in separate module environments.
const waitUntilStorage: AsyncLocalStorage<WaitUntil> =
  shared[storageKey] ?? new AsyncLocalStorage<WaitUntil>();
shared[storageKey] = waitUntilStorage;

function withWaitUntil<T>(waitUntil: WaitUntil, callback: () => T): T {
  if (waitUntilStorage.getStore() === waitUntil) return callback();
  return waitUntilStorage.run(waitUntil, callback);
}

function getWaitUntil(): WaitUntil | undefined {
  return waitUntilStorage.getStore();
}

export type { WaitUntil };
export { getWaitUntil, withWaitUntil };
