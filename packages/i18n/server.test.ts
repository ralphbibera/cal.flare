import { createInstance } from "i18next";
import { describe, expect, it, vi } from "vitest";
import localeConfig from "../../i18n.json";
import { getTranslation, loadTranslations, mergeWithEnglishFallback } from "./server";

describe("mergeWithEnglishFallback", () => {
  it("should merge locale translations with English fallback", () => {
    const localeTranslations = {
      // Override some existing English keys
      hello: "Bonjour",
      goodbye: "Au revoir",
      // Add new locale-specific keys
      locale_only: "French only text",
    };

    const result = mergeWithEnglishFallback(localeTranslations);

    // Check that locale translations override English
    expect(result.hello).toBe("Bonjour");
    expect(result.goodbye).toBe("Au revoir");

    // Check that locale-specific keys are preserved
    expect(result.locale_only).toBe("French only text");

    // Check that English fallback keys are present (using actual keys from the real file)
    expect(result).toHaveProperty("welcome");
    expect(result).toHaveProperty("cancel");

    // Verify the structure - should have both English and locale keys
    expect(Object.keys(result)).toContain("hello"); // overridden
    expect(Object.keys(result)).toContain("locale_only"); // locale-specific
    expect(Object.keys(result).length).toBeGreaterThan(3); // Should have many keys from English
  });

  it("should use English translations as fallback when locale translations are empty", () => {
    const localeTranslations = {};

    const result = mergeWithEnglishFallback(localeTranslations);

    // Should return all English translations
    expect(result).toHaveProperty("welcome");
    expect(result).toHaveProperty("cancel");
    expect(Object.keys(result).length).toBeGreaterThan(100); // English file has many keys
  });

  it("should prioritize locale translations over English when keys overlap", () => {
    const localeTranslations = {
      welcome: "Bienvenido",
      cancel: "Cancelar",
    };

    const result = mergeWithEnglishFallback(localeTranslations);

    // Spanish should override English
    expect(result.welcome).toBe("Bienvenido");
    expect(result.cancel).toBe("Cancelar");

    // Should still have other English keys
    expect(Object.keys(result).length).toBeGreaterThan(100);
  });

  it("should handle locale translations with additional keys not in English", () => {
    const localeTranslations = {
      // Override existing English key
      welcome: "Ciao",
      // Add new keys not in English
      italian_greeting: "Buongiorno",
      italian_phrase: "Come stai?",
    };

    const result = mergeWithEnglishFallback(localeTranslations);

    // Check overridden key
    expect(result.welcome).toBe("Ciao");

    // Check Italian-specific keys
    expect(result.italian_greeting).toBe("Buongiorno");
    expect(result.italian_phrase).toBe("Come stai?");

    // Should have English keys plus the new Italian ones
    expect(Object.keys(result).length).toBeGreaterThan(100);
    expect(Object.keys(result)).toContain("italian_greeting");
    expect(Object.keys(result)).toContain("italian_phrase");
  });

  it("deeply freezes merged dictionaries without freezing caller-owned nested inputs", () => {
    const nested = { custom_action: "Custom" };
    const shallowFrozenNested = Object.freeze({ inner: { label: "Inner" } });
    const result = mergeWithEnglishFallback({
      custom_group: nested,
      shallow_group: shallowFrozenNested,
    });

    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.booking_audit_action)).toBe(true);
    expect(Object.isFrozen(result.custom_group)).toBe(true);
    expect(Object.isFrozen(nested)).toBe(false);

    const frozenShallow = result.shallow_group;
    if (typeof frozenShallow === "string") throw new Error("Expected nested shallow_group object");
    expect(Object.isFrozen(frozenShallow)).toBe(true);
    expect(Object.isFrozen(frozenShallow.inner)).toBe(true);
    expect(Object.isFrozen(shallowFrozenNested.inner)).toBe(false);
  });
});

describe("loadTranslations", () => {
  it("returns bundled English translations for locale 'en'", async () => {
    const result = await loadTranslations("en", "common");

    expect(result).toHaveProperty("welcome", "Welcome");
    expect(result).toHaveProperty("cancel", "Cancel");
    expect(Object.keys(result).length).toBeGreaterThan(100);
  });

  it("returns French translations merged with English fallback", async () => {
    const result = await loadTranslations("fr", "common");

    expect(result).toHaveProperty("welcome", "Bienvenue");
    expect(result).toHaveProperty("cancel", "Annuler");
    expect(result.busy_time).toEqual((await loadTranslations("en", "common")).busy_time);
    expect(Object.keys(result).length).toBeGreaterThan(100);
  });

  it("aliases 'zh' to 'zh-CN'", async () => {
    const zhResult = await loadTranslations("zh", "common");
    const zhCNResult = await loadTranslations("zh-CN", "common");

    expect(zhResult).toBe(zhCNResult);
  });

  it("falls back to cached English dictionary for unsupported locales", async () => {
    const enResult = await loadTranslations("en", "common");
    const result = await loadTranslations("xx-INVALID", "common");

    expect(result).toBe(enResult);
    expect(result).toHaveProperty("welcome", "Welcome");
    expect(result).toHaveProperty("cancel", "Cancel");
  });

  it("falls back to 'common' namespace for unsupported namespaces", async () => {
    const result = await loadTranslations("en", "nonexistent-namespace");

    expect(result).toHaveProperty("welcome", "Welcome");
    expect(Object.keys(result).length).toBeGreaterThan(100);
  });

  it("returns cached frozen dictionaries across repeated and concurrent calls without cloning", async () => {
    const cloneSpy = vi.spyOn(globalThis, "structuredClone");
    try {
      const [firstEn, secondEn] = await Promise.all([
        loadTranslations("en", "common"),
        loadTranslations("en", "common"),
      ]);
      const [firstNl, secondNl] = await Promise.all([
        loadTranslations("nl", "common"),
        loadTranslations("nl", "common"),
      ]);
      const thirdNl = await loadTranslations("nl", "common");

      expect(firstEn).toBe(secondEn);
      expect(firstNl).toBe(secondNl);
      expect(secondNl).toBe(thirdNl);
      expect(Object.isFrozen(firstEn)).toBe(true);
      expect(Object.isFrozen(firstEn.booking_audit_action)).toBe(true);
      expect(Object.isFrozen(firstNl)).toBe(true);
      expect(Object.isFrozen(firstNl.booking_audit_action)).toBe(true);
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("includes English fallback keys missing from the locale file", async () => {
    const enResult = await loadTranslations("en", "common");
    const frResult = await loadTranslations("fr", "common");

    for (const key of Object.keys(enResult)) {
      expect(frResult).toHaveProperty(key);
    }
  });
});

describe("getTranslation", () => {
  it("returns a function that translates English keys", async () => {
    const t = await getTranslation("en", "common");

    expect(typeof t).toBe("function");
    expect(t("welcome")).toBe("Welcome");
    expect(t("cancel")).toBe("Cancel");
  });

  it("returns a function that translates French keys", async () => {
    const t = await getTranslation("fr", "common");

    expect(t("welcome")).toBe("Bienvenue");
    expect(t("cancel")).toBe("Annuler");
  });

  it("initializes i18next cleanly with frozen dictionaries including initImmediate: false", async () => {
    const frozenFr = await loadTranslations("fr", "common");
    const instance = createInstance();

    await instance.init({
      lng: "fr",
      resources: { fr: { common: frozenFr } },
      initImmediate: false,
    });

    const t = instance.getFixedT("fr", "common");
    expect(t("welcome")).toBe("Bienvenue");
    expect(t("busy_time.busy")).toBe("Busy");
    expect(t("booking_audit_action.created", { host: "Cal" })).toBe("Réservé avec Cal");
  });

  it("returns the key itself for missing translation keys", async () => {
    const t = await getTranslation("en", "common");

    expect(t("this_key_does_not_exist")).toBe("this_key_does_not_exist");
  });

  it("returns consistent translations from independent requests", async () => {
    const first = await getTranslation("es", "common");
    const second = await getTranslation("es", "common");

    expect(first("welcome")).toBe(second("welcome"));
    expect(first("cancel")).toBe(second("cancel"));
  });

  it("returns different translation functions for different locales", async () => {
    const enT = await getTranslation("en", "common");
    const frT = await getTranslation("fr", "common");

    expect(enT("welcome")).not.toBe(frT("welcome"));
  });
});

describe("request translation policy", () => {
  it("keeps concurrent locales, Chinese alias and unsupported namespace fallback independent", async () => {
    const [en, de, ar, zh, zhCN, unknown] = await Promise.all(
      ["en", "de", "ar", "zh", "zh-CN", "unknown"].map((locale) => getTranslation(locale, "vital"))
    );
    expect(en("welcome")).toBe("Welcome");
    expect(de("welcome")).toBe("Willkommen");
    expect(ar("welcome")).toBe("مرحبًا");
    expect(zh("welcome")).toBe(zhCN("welcome"));
    expect(unknown("welcome")).toBe("Welcome");
    expect(en("continue_with", { appName: "<Cal>" })).toBe("Continue with &lt;Cal&gt;");
  });

  it.each(
    localeConfig.locale.targets
  )("loads the original %s dictionary with English fallback", async (locale) => {
    const dictionary = await loadTranslations(locale, "common");
    const original = await import(`./locales/${locale}/common.json`);
    expect(dictionary).toEqual({ ...mergeWithEnglishFallback({}), ...original.default });
  });

  it("rejects top-level and nested mutations on cached frozen dictionaries", async () => {
    const english = await loadTranslations("en", "common");
    expect(() => {
      Object.assign(english, { welcome: "changed" });
    }).toThrow(TypeError);

    const audit = english.booking_audit_action;
    if (typeof audit === "string") throw new Error("Expected original nested audit dictionary");
    expect(() => {
      Object.assign(audit, { created: "changed" });
    }).toThrow(TypeError);

    expect((await getTranslation("en", "common"))("booking_audit_action.created", { host: "Cal" })).toBe(
      "Booked with Cal"
    );
    expect((await getTranslation("en", "common"))("welcome")).toBe("Welcome");
    expect(mergeWithEnglishFallback({}).welcome).toBe("Welcome");
  });
});
