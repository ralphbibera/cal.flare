import { withD1Database } from "@calcom/prisma/d1";
import type { D1Database } from "@cloudflare/workers-types";
import { buildLegacyCtx } from "@lib/buildLegacyCtx";
import type { GetServerSideProps, GetServerSidePropsContext } from "next";
import { notFound, redirect } from "next/navigation";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Params, ReadonlyHeaders, ReadonlyRequestCookies, SearchParams } from "./_types";
import { withAppDirSsr } from "./WithAppDirSsr";

vi.mock("next/navigation", () => ({
  redirect: vi.fn((destination: string): never => {
    throw new Error(`NEXT_REDIRECT:${destination}`);
  }),
  notFound: vi.fn((): never => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

const unexpectedD1Call = (): never => {
  throw new Error("D1 queries are not expected in WithAppDirSsr unit tests");
};

const createStubD1Database = (): D1Database => ({
  prepare: unexpectedD1Call,
  batch: unexpectedD1Call,
  exec: unexpectedD1Call,
  withSession: unexpectedD1Call,
  dump: unexpectedD1Call,
});

const createLegacyContext = ({
  params = { user: "alice", type: "30min" },
  searchParams = {},
  headers = { host: "cal.example" },
  cookies = {},
}: {
  params?: Params;
  searchParams?: SearchParams;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
} = {}): GetServerSidePropsContext =>
  buildLegacyCtx(
    new Headers(headers) as unknown as ReadonlyHeaders,
    {
      getAll: () => Object.entries(cookies).map(([name, value]) => ({ name, value })),
    } as unknown as ReadonlyRequestCookies,
    params,
    searchParams
  );

describe("withAppDirSsr", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("executes getServerSideProps once across generateMetadata and ServerPage within the same D1 request scope", async () => {
    const db = createStubD1Database();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const getServerSideProps = vi.fn<GetServerSideProps<{ title: string; user: string }>>(async (ctx) => {
      started.resolve();
      await gate.promise;
      return {
        props: { title: "30 Min Meeting", user: String(ctx.params?.user ?? "") },
      };
    });
    const getData = withAppDirSsr(getServerSideProps);

    await withD1Database({ DB: db }, async () => {
      const metadataCtx = createLegacyContext({
        params: { user: "alice", type: "30min" },
        searchParams: { month: "2026-12", date: "2026-12-15", ignored: undefined },
      });
      const pageCtx = createLegacyContext({
        params: { type: "30min", user: "alice" },
        searchParams: { date: "2026-12-15", month: "2026-12" },
      });
      expect(Object.is(metadataCtx, pageCtx)).toBe(false);

      const metadataPromise = getData(metadataCtx);
      await started.promise;
      const pagePromise = getData(pageCtx);
      gate.resolve();

      const [metadataProps, pageProps] = await Promise.all([metadataPromise, pagePromise]);
      expect(getServerSideProps).toHaveBeenCalledTimes(1);
      expect(metadataProps).toEqual({ title: "30 Min Meeting", user: "alice" });
      expect(pageProps).toEqual({ title: "30 Min Meeting", user: "alice" });
      expect(metadataProps).not.toBe(pageProps);

      const sequentialProps = await withAppDirSsr(getServerSideProps)(
        createLegacyContext({
          params: { user: "alice", type: "30min" },
          searchParams: { month: "2026-12", date: "2026-12-15" },
        })
      );
      expect(sequentialProps).toEqual({ title: "30 Min Meeting", user: "alice" });
      expect(getServerSideProps).toHaveBeenCalledTimes(1);
    });
  });

  it("does not collide when params, searchParams, headers, resolvedUrl, or cookies differ within the same request", async () => {
    const db = createStubD1Database();
    const getServerSideProps = vi.fn<
      GetServerSideProps<{
        user: string;
        month: string | string[] | undefined;
        host: string | undefined;
        forcedSlug: string | string[] | undefined;
        acceptLanguage: string | string[] | undefined;
        resolvedUrl: string | undefined;
        session: string | undefined;
      }>
    >(async (ctx) => ({
      props: {
        user: String(ctx.params?.user ?? ""),
        month: ctx.query.month,
        host: ctx.req.headers.host,
        forcedSlug: ctx.req.headers["x-cal-force-slug"],
        acceptLanguage: ctx.req.headers["accept-language"],
        resolvedUrl: ctx.resolvedUrl,
        session: ctx.req.cookies.session,
      },
    }));
    const getData = withAppDirSsr(getServerSideProps);
    const base = { params: { user: "alice", type: "30min" }, searchParams: { month: "2026-12" } };

    await withD1Database({ DB: db }, async () => {
      const results = await Promise.all([
        getData(createLegacyContext(base)),
        getData(createLegacyContext({ ...base, params: { user: "bob", type: "30min" } })),
        getData(createLegacyContext({ ...base, searchParams: { month: "2027-01" } })),
        getData(createLegacyContext({ ...base, searchParams: { month: ["2026-12", "2027-01"] } })),
        getData(createLegacyContext({ ...base, searchParams: { month: "2026-12,2027-01" } })),
        getData(createLegacyContext({ ...base, headers: { host: "acme.cal.example" } })),
        getData(
          createLegacyContext({
            ...base,
            headers: { host: "cal.example", "x-cal-force-slug": "acme" },
          })
        ),
        getData(
          createLegacyContext({
            ...base,
            headers: { host: "cal.example", "accept-language": "fr-FR" },
          })
        ),
        getData(createLegacyContext({ ...base, cookies: { session: "token-1" } })),
        getData({ ...createLegacyContext(base), resolvedUrl: "/alice/30min?month=2026-12" }),
      ]);

      expect(getServerSideProps).toHaveBeenCalledTimes(10);
      expect(results[0].user).toBe("alice");
      expect(results[1].user).toBe("bob");
      expect(results[2].month).toBe("2027-01");
      expect(results[3].month).toEqual(["2026-12", "2027-01"]);
      expect(results[4].month).toBe("2026-12,2027-01");
      expect(results[5].host).toBe("acme.cal.example");
      expect(results[6].forcedSlug).toBe("acme");
      expect(results[7].acceptLanguage).toBe("fr-FR");
      expect(results[8].session).toBe("token-1");
      expect(results[9].resolvedUrl).toBe("/alice/30min?month=2026-12");
    });
  });

  it("does not collide across distinct getServerSideProps functions in the same request", async () => {
    const db = createStubD1Database();
    const firstLoader = vi.fn<GetServerSideProps<{ source: string }>>(async () => ({
      props: { source: "user-page" },
    }));
    const secondLoader = vi.fn<GetServerSideProps<{ source: string }>>(async () => ({
      props: { source: "event-type-page" },
    }));

    await withD1Database({ DB: db }, async () => {
      const [first, second] = await Promise.all([
        withAppDirSsr(firstLoader)(createLegacyContext({ params: { user: "alice" } })),
        withAppDirSsr(secondLoader)(createLegacyContext({ params: { user: "alice" } })),
      ]);
      expect(first).toEqual({ source: "user-page" });
      expect(second).toEqual({ source: "event-type-page" });
      expect(firstLoader).toHaveBeenCalledTimes(1);
      expect(secondLoader).toHaveBeenCalledTimes(1);
    });
  });

  it("never shares cached promises or results across separate withD1Database request scopes", async () => {
    const db = createStubD1Database();
    let callCount = 0;
    const getServerSideProps = vi.fn<GetServerSideProps<{ requestNumber: number }>>(async () => {
      callCount += 1;
      const current = callCount;
      await Promise.resolve();
      return { props: { requestNumber: current } };
    });
    const getData = withAppDirSsr(getServerSideProps);
    const runScopedPair = () =>
      withD1Database({ DB: db }, async () => {
        const [metadata, page] = await Promise.all([
          getData(createLegacyContext()),
          getData(createLegacyContext()),
        ]);
        expect(metadata).toEqual(page);
        return page;
      });

    const [firstRequestResult, secondRequestResult] = await Promise.all([runScopedPair(), runScopedPair()]);
    expect(getServerSideProps).toHaveBeenCalledTimes(2);
    expect(firstRequestResult.requestNumber).not.toBe(secondRequestResult.requestNumber);
  });

  it("triggers redirect on every caller while executing getServerSideProps once per request", async () => {
    const db = createStubD1Database();
    const destination = "https://acme.cal.example/alice/30min?orgRedirection=true";
    const getServerSideProps = vi.fn<GetServerSideProps<Record<string, never>>>(async () => ({
      redirect: { destination, permanent: false },
    }));
    const getData = withAppDirSsr(getServerSideProps);

    await withD1Database({ DB: db }, async () => {
      await expect(getData(createLegacyContext())).rejects.toThrow(`NEXT_REDIRECT:${destination}`);
      await expect(getData(createLegacyContext())).rejects.toThrow(`NEXT_REDIRECT:${destination}`);
    });

    expect(getServerSideProps).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledTimes(2);
    expect(redirect).toHaveBeenNthCalledWith(1, destination);
    expect(redirect).toHaveBeenNthCalledWith(2, destination);
  });

  it("triggers notFound on every caller while executing getServerSideProps once per request", async () => {
    const db = createStubD1Database();
    const getServerSideProps = vi.fn<GetServerSideProps<Record<string, never>>>(async () => ({
      notFound: true,
    }));
    const getData = withAppDirSsr(getServerSideProps);

    await withD1Database({ DB: db }, async () => {
      const [metadataOutcome, pageOutcome] = await Promise.allSettled([
        getData(createLegacyContext()),
        getData(createLegacyContext()),
      ]);
      expect(metadataOutcome).toMatchObject({ status: "rejected" });
      expect(pageOutcome).toMatchObject({ status: "rejected" });
    });

    expect(getServerSideProps).toHaveBeenCalledTimes(1);
    expect(notFound).toHaveBeenCalledTimes(2);
  });

  it("shares in-flight rejections cleanly, evicts failed entries, and does not poison unrelated keys", async () => {
    const db = createStubD1Database();
    let shouldFailAlice = true;
    const gate = Promise.withResolvers<void>();
    const getServerSideProps = vi.fn<GetServerSideProps<{ user: string }>>(async (ctx) => {
      const user = String(ctx.params?.user ?? "");
      if (user === "alice") {
        await gate.promise;
        if (shouldFailAlice) throw new Error("transient loader failure");
      }
      return { props: { user } };
    });
    const getData = withAppDirSsr(getServerSideProps);

    await withD1Database({ DB: db }, async () => {
      const aliceFirst = getData(createLegacyContext({ params: { user: "alice", type: "30min" } }));
      const aliceSecond = getData(createLegacyContext({ params: { user: "alice", type: "30min" } }));
      const bobResult = await getData(createLegacyContext({ params: { user: "bob", type: "30min" } }));
      expect(bobResult).toEqual({ user: "bob" });

      gate.resolve();
      await expect(aliceFirst).rejects.toThrow("transient loader failure");
      await expect(aliceSecond).rejects.toThrow("transient loader failure");
      expect(getServerSideProps).toHaveBeenCalledTimes(2);

      // Bob's cached entry remains intact while Alice's failed entry was evicted for retry.
      await expect(getData(createLegacyContext({ params: { user: "bob", type: "30min" } }))).resolves.toEqual(
        { user: "bob" }
      );
      expect(getServerSideProps).toHaveBeenCalledTimes(2);

      shouldFailAlice = false;
      await expect(
        getData(createLegacyContext({ params: { user: "alice", type: "30min" } }))
      ).resolves.toEqual({ user: "alice" });
      expect(getServerSideProps).toHaveBeenCalledTimes(3);
    });
  });

  it("falls back safely without caching when called outside a withD1Database request scope", async () => {
    let counter = 0;
    const getServerSideProps = vi.fn<GetServerSideProps<{ count: number }>>(async () => ({
      props: { count: ++counter },
    }));
    const getData = withAppDirSsr(getServerSideProps);

    expect(await getData(createLegacyContext())).toEqual({ count: 1 });
    expect(await getData(createLegacyContext())).toEqual({ count: 2 });
    expect(getServerSideProps).toHaveBeenCalledTimes(2);
  });

  it("shares the request cache across separately evaluated server module graphs", async () => {
    const db = createStubD1Database();
    const getServerSideProps = vi.fn<GetServerSideProps<{ user: string }>>(async (ctx) => ({
      props: { user: String(ctx.params?.user ?? "") },
    }));

    vi.resetModules();
    const firstGraph = await import("./WithAppDirSsr");
    vi.resetModules();
    const secondGraph = await import("./WithAppDirSsr");

    await withD1Database({ DB: db }, async () => {
      const [fromFirstGraph, fromSecondGraph] = await Promise.all([
        firstGraph.withAppDirSsr(getServerSideProps)(createLegacyContext({ params: { user: "alice" } })),
        secondGraph.withAppDirSsr(getServerSideProps)(createLegacyContext({ params: { user: "alice" } })),
      ]);
      expect(fromFirstGraph).toEqual({ user: "alice" });
      expect(fromSecondGraph).toEqual({ user: "alice" });
      expect(getServerSideProps).toHaveBeenCalledTimes(1);
    });
  });
});
