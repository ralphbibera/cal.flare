import type { JSX } from "react";
import { createElement } from "react";
import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockHeaders,
  mockCookies,
  mockUserTypeGssp,
  mockBookingUidGssp,
  MockUserTypeView,
  MockBookingSingleView,
}: {
  mockHeaders: Mock;
  mockCookies: Mock;
  mockUserTypeGssp: Mock;
  mockBookingUidGssp: Mock;
  MockUserTypeView: () => JSX.Element;
  MockBookingSingleView: () => JSX.Element;
} = vi.hoisted(() => ({
  mockHeaders: vi.fn(),
  mockCookies: vi.fn(),
  mockUserTypeGssp: vi.fn(),
  mockBookingUidGssp: vi.fn(),
  MockUserTypeView: (): JSX.Element => createElement("div", null, "user-type-embed-view"),
  MockBookingSingleView: (): JSX.Element => createElement("div", null, "booking-single-embed-view"),
}));

vi.mock("next/headers", () => ({ headers: mockHeaders, cookies: mockCookies }));
vi.mock("@calcom/features/auth/lib/cal-session-cookie", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@calcom/features/auth/lib/cal-session-cookie")>()),
  getCalSessionLocale: vi.fn().mockResolvedValue(null),
}));
vi.mock("@server/lib/[user]/[type]/getServerSideProps", () => ({ getServerSideProps: mockUserTypeGssp }));
vi.mock("~/bookings/views/bookings-single-view.getServerSideProps", () => ({
  getServerSideProps: mockBookingUidGssp,
}));
vi.mock("~/users/views/users-type-public-view", () => ({ default: MockUserTypeView }));
vi.mock("~/bookings/views/bookings-single-view", () => ({ default: MockBookingSingleView }));

import * as i18nServer from "@calcom/i18n/server";
import UserTypeEmbedPage from "app/(booking-page-wrapper)/[user]/[type]/embed/page";
import BookingUidEmbedPage from "app/(booking-page-wrapper)/booking/[uid]/embed/page";
import { CustomI18nProvider } from "app/CustomI18nProvider";

function stubRequestHeaders(acceptLanguage?: string): void {
  const requestHeaders = new Headers();
  if (acceptLanguage) requestHeaders.set("accept-language", acceptLanguage);
  mockHeaders.mockResolvedValue(requestHeaders);
  mockCookies.mockResolvedValue({ getAll: () => [] });
}

const USER_TYPE_ARGS = {
  params: Promise.resolve({ user: "alice", type: "30min" }),
  searchParams: Promise.resolve({}),
};
const BOOKING_UID_ARGS = {
  params: Promise.resolve({ uid: "booking-123" }),
  searchParams: Promise.resolve({}),
};

describe("embed booking page i18n provider deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubRequestHeaders("en-US,en;q=0.9");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips CustomI18nProvider on /[user]/[type]/embed when interfaceLanguage is unset or matches request locale", async () => {
    const loadSpy = vi.spyOn(i18nServer, "loadTranslations");
    mockUserTypeGssp.mockResolvedValue({ props: { eventData: {} } });
    expect((await UserTypeEmbedPage(USER_TYPE_ARGS)).type).toBe(MockUserTypeView);

    stubRequestHeaders("fr-FR,fr;q=0.9");
    mockUserTypeGssp.mockResolvedValue({ props: { eventData: { interfaceLanguage: "fr" } } });
    expect((await UserTypeEmbedPage(USER_TYPE_ARGS)).type).toBe(MockUserTypeView);
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it("wraps /[user]/[type]/embed in CustomI18nProvider when interfaceLanguage differs from request locale", async () => {
    mockUserTypeGssp.mockResolvedValue({ props: { eventData: { interfaceLanguage: "fr" } } });
    const element = await UserTypeEmbedPage(USER_TYPE_ARGS);
    expect(element.type).toBe(CustomI18nProvider);
    expect(element.props.locale).toBe("fr");
    expect(element.props.ns).toBe("common");
    expect(element.props.translations).toEqual(await i18nServer.loadTranslations("fr", "common"));
  });

  it("skips CustomI18nProvider on /booking/[uid]/embed when interfaceLanguage is unset or matches request locale", async () => {
    const loadSpy = vi.spyOn(i18nServer, "loadTranslations");
    mockBookingUidGssp.mockResolvedValue({ props: { eventType: {} } });
    expect((await BookingUidEmbedPage(BOOKING_UID_ARGS)).type).toBe(MockBookingSingleView);

    mockBookingUidGssp.mockResolvedValue({ props: { eventType: { interfaceLanguage: "en" } } });
    expect((await BookingUidEmbedPage(BOOKING_UID_ARGS)).type).toBe(MockBookingSingleView);
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it("wraps /booking/[uid]/embed in CustomI18nProvider when interfaceLanguage differs from request locale", async () => {
    mockBookingUidGssp.mockResolvedValue({ props: { eventType: { interfaceLanguage: "de" } } });
    const element = await BookingUidEmbedPage(BOOKING_UID_ARGS);
    expect(element.type).toBe(CustomI18nProvider);
    expect(element.props.locale).toBe("de");
    expect(element.props.ns).toBe("common");
    expect(element.props.translations).toEqual(await i18nServer.loadTranslations("de", "common"));
  });
});
