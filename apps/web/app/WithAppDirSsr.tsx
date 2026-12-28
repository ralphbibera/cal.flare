import type { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingHttpHeaders } from "node:http";
import type { ParsedUrlQuery } from "node:querystring";
import type { D1RequestScope } from "@calcom/prisma/d1";
import type { GetServerSideProps, GetServerSidePropsContext } from "next";
import { notFound, redirect } from "next/navigation";

type ResolvedSsrOutcome<T> =
  | { readonly kind: "redirect"; readonly destination: string }
  | { readonly kind: "notFound" }
  | { readonly kind: "props"; readonly props: T };

class HandlerOutcomeRegistry {
  private readonly entries = new WeakMap<object, Map<string, Promise<ResolvedSsrOutcome<object>>>>();

  getOrCreate<T extends object>(handler: GetServerSideProps<T>): Map<string, Promise<ResolvedSsrOutcome<T>>> {
    let cache = this.entries.get(handler);
    if (!cache) {
      cache = new Map();
      this.entries.set(handler, cache);
    }
    return cache as Map<string, Promise<ResolvedSsrOutcome<T>>>;
  }
}

const d1RequestStorageKey = Symbol.for("calflare.d1.request-storage");
const appDirSsrCacheKey = Symbol.for("calflare.web.app-dir-ssr-cache");

const shared: typeof globalThis & {
  [d1RequestStorageKey]?: AsyncLocalStorage<D1RequestScope>;
  [appDirSsrCacheKey]?: WeakMap<D1RequestScope, HandlerOutcomeRegistry>;
} = globalThis;

const getRequestCaches = (): WeakMap<D1RequestScope, HandlerOutcomeRegistry> => {
  const existing = shared[appDirSsrCacheKey];
  if (existing) return existing;
  // Keyed by D1RequestScope so generateMetadata and ServerPage share one loader run per HTTP request
  // without ever retaining D1 promises or props across requests in workerd.
  const created = new WeakMap<D1RequestScope, HandlerOutcomeRegistry>();
  shared[appDirSsrCacheKey] = created;
  return created;
};

const requestCaches: WeakMap<D1RequestScope, HandlerOutcomeRegistry> = getRequestCaches();

const compareKeys = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

const canonicalizeQueryRecord = (
  record: ParsedUrlQuery | undefined
): ReadonlyArray<readonly [string, string | readonly string[]]> | null => {
  if (!record) return null;
  return Object.entries(record)
    .filter((entry): entry is [string, string | string[]] => entry[1] !== undefined)
    .sort(compareKeys);
};

const canonicalizeCookieRecord = (
  cookies: Partial<Record<string, string>> | undefined
): ReadonlyArray<readonly [string, string]> | null => {
  if (!cookies) return null;
  return Object.entries(cookies)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(compareKeys);
};

const readHeaderValue = (
  headers: IncomingHttpHeaders | Headers | undefined,
  targetName: string
): string | readonly string[] | null => {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(targetName);
  const direct = headers[targetName];
  if (direct !== undefined) return direct;
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && name.toLowerCase() === targetName) {
      return value;
    }
  }
  return null;
};

const buildContextCacheKey = (context: GetServerSidePropsContext): string =>
  JSON.stringify({
    params: canonicalizeQueryRecord(context.params),
    query: canonicalizeQueryRecord(context.query),
    resolvedUrl: context.resolvedUrl ?? null,
    reqUrl: context.req?.url ?? null,
    locale: context.locale ?? null,
    preview: context.preview ?? null,
    draftMode: context.draftMode ?? null,
    forwardedHost: readHeaderValue(context.req?.headers, "x-forwarded-host"),
    host: readHeaderValue(context.req?.headers, "host"),
    forcedSlug: readHeaderValue(context.req?.headers, "x-cal-force-slug"),
    acceptLanguage: readHeaderValue(context.req?.headers, "accept-language"),
    authorization: readHeaderValue(context.req?.headers, "authorization"),
    cookieHeader: readHeaderValue(context.req?.headers, "cookie"),
    cookies: canonicalizeCookieRecord(context.req?.cookies),
  });

const resolveSsrOutcome = async <T extends object>(
  getServerSideProps: GetServerSideProps<T>,
  context: GetServerSidePropsContext
): Promise<ResolvedSsrOutcome<T>> => {
  const ssrResponse = await getServerSideProps(context);

  if ("redirect" in ssrResponse) {
    return { kind: "redirect", destination: ssrResponse.redirect.destination };
  }
  if ("notFound" in ssrResponse) {
    return { kind: "notFound" };
  }

  const props = await Promise.resolve(ssrResponse.props);
  return { kind: "props", props };
};

// Re-apply navigation throws per caller so both generateMetadata and ServerPage observe redirects/404s.
const applySsrOutcome = <T extends object>(outcome: ResolvedSsrOutcome<T>): T => {
  switch (outcome.kind) {
    case "redirect":
      return redirect(outcome.destination);
    case "notFound":
      return notFound();
    case "props":
      return { ...outcome.props };
  }
};

export const withAppDirSsr =
  <T extends object = Record<string, unknown>>(getServerSideProps: GetServerSideProps<T>) =>
  async (context: GetServerSidePropsContext): Promise<T> => {
    const requestScope = shared[d1RequestStorageKey]?.getStore();
    if (!requestScope) {
      return applySsrOutcome(await resolveSsrOutcome(getServerSideProps, context));
    }

    let registry = requestCaches.get(requestScope);
    if (!registry) {
      registry = new HandlerOutcomeRegistry();
      requestCaches.set(requestScope, registry);
    }

    const handlerCache = registry.getOrCreate(getServerSideProps);

    const cacheKey = buildContextCacheKey(context);
    let pending = handlerCache.get(cacheKey);
    if (!pending) {
      const created = resolveSsrOutcome(getServerSideProps, context).catch((error: unknown) => {
        if (handlerCache.get(cacheKey) === created) {
          handlerCache.delete(cacheKey);
        }
        throw error;
      });
      pending = created;
      handlerCache.set(cacheKey, pending);
    }

    return applySsrOutcome(await pending);
  };
