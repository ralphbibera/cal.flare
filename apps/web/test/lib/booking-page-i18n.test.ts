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
  MockUserTypeView: (): JSX.Element => createElement("div", null, "user-type-view"),
  MockBookingSingleView: (): JSX.Element => createElement("div", null, "booking-single-view"),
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
vi.mock("app/_utils", () => ({ generateMeetingMetadata: vi.fn(), _generateMetadata: vi.fn() }));

import * as i18nServer from "@calcom/i18n/server";
import UserTypePage from "app/(booking-page-wrapper)/[user]/[type]/page";
import BookingUidPage from "app/(booking-page-wrapper)/booking/[uid]/page";
import { CustomI18nProvider } from "app/CustomI18nProvider";

function stubRequestHeaders(acceptLanguage?: string): void {
  const requestHeaders = new Headers();
  if (acceptLanguage) requestHeaders.set("accept-language", acceptLanguage);
  mockHeaders.mockResolvedValue(requestHeaders);
  mockCookies.mockResolvedValue({ getAll: () => [] });
}

describe("booking page i18n provider deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubRequestHeaders("en-US,en;q=0.9");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips CustomI18nProvider on /[user]/[type] when interfaceLanguage is unset or matches request locale", async () => {
    const loadSpy = vi.spyOn(i18nServer, "loadTranslations");

    mockUserTypeGssp.mockResolvedValue({ props: { eventData: {} } });
    const unsetEl = await UserTypePage({
      params: Promise.resolve({ user: "alice", type: "30min" }),
      searchParams: Promise.resolve({}),
    });
    expect(unsetEl.type).toBe(MockUserTypeView);

    stubRequestHeaders("fr-FR,fr;q=0.9");
    mockUserTypeGssp.mockResolvedValue({ props: { eventData: { interfaceLanguage: "fr" } } });
    const matchingEl = await UserTypePage({
      params: Promise.resolve({ user: "alice", type: "30min" }),
      searchParams: Promise.resolve({}),
    });
    expect(matchingEl.type).toBe(MockUserTypeView);
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it("wraps /[user]/[type] in CustomI18nProvider when interfaceLanguage differs from request locale", async () => {
    mockUserTypeGssp.mockResolvedValue({ props: { eventData: { interfaceLanguage: "fr" } } });
    const element = await UserTypePage({
      params: Promise.resolve({ user: "alice", type: "30min" }),
      searchParams: Promise.resolve({}),
    });
    expect(element.type).toBe(CustomI18nProvider);
    expect(element.props.locale).toBe("fr");
    expect(element.props.ns).toBe("common");
    expect(element.props.translations).toBe(await i18nServer.loadTranslations("fr", "common"));
  });

  it("skips CustomI18nProvider on /booking/[uid] when interfaceLanguage matches request locale", async () => {
    const loadSpy = vi.spyOn(i18nServer, "loadTranslations");
    mockBookingUidGssp.mockResolvedValue({ props: { eventType: { interfaceLanguage: "en" } } });
    const element = await BookingUidPage({
      params: Promise.resolve({ uid: "booking-123" }),
      searchParams: Promise.resolve({}),
    });
    expect(element.type).toBe(MockBookingSingleView);
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it("wraps /booking/[uid] in CustomI18nProvider when interfaceLanguage differs from request locale", async () => {
    mockBookingUidGssp.mockResolvedValue({ props: { eventType: { interfaceLanguage: "de" } } });
    const element = await BookingUidPage({
      params: Promise.resolve({ uid: "booking-123" }),
      searchParams: Promise.resolve({}),
    });
    expect(element.type).toBe(CustomI18nProvider);
    expect(element.props.locale).toBe("de");
    expect(element.props.ns).toBe("common");
    expect(element.props.translations).toBe(await i18nServer.loadTranslations("de", "common"));
  });
});
