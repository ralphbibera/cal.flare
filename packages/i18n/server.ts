import type { TFunction } from "i18next";
import { createInstance } from "i18next";
import englishTranslations from "./locales/en/common.json";
import type { TranslationDictionary } from "./resources";
import { i18n, loadDictionary } from "./resources";

const deeplyFrozen = new WeakSet<object>();

function isNestedDictionary(value: unknown): value is TranslationDictionary {
  return typeof value === "object" && value !== null;
}

function freezeDictionary(
  dictionary: TranslationDictionary,
  cloneUnfrozenChildren: boolean = false
): Readonly<TranslationDictionary> {
  if (deeplyFrozen.has(dictionary)) return dictionary;

  let target = dictionary;
  for (const [key, value] of Object.entries(target)) {
    if (!isNestedDictionary(value) || deeplyFrozen.has(value)) continue;

    const childInput = cloneUnfrozenChildren && !Object.isFrozen(value) ? { ...value } : value;
    const frozenChild = freezeDictionary(childInput, cloneUnfrozenChildren);
    if (frozenChild !== value) {
      if (target === dictionary && Object.isFrozen(target)) {
        target = { ...target };
      }
      target[key] = frozenChild;
    }
  }

  const frozen = Object.isFrozen(target) ? target : Object.freeze(target);
  deeplyFrozen.add(frozen);
  return frozen;
}

const englishDictionary: Readonly<TranslationDictionary> = freezeDictionary(englishTranslations);
const mergedCache: Map<string, Readonly<TranslationDictionary>> = new Map([["en", englishDictionary]]);

function resolveLocale(locale: string): string {
  const requestedLocale = locale === "zh" ? "zh-CN" : locale;
  return i18n.locales.includes(requestedLocale) ? requestedLocale : "en";
}

export function mergeWithEnglishFallback(
  localeTranslations: Readonly<TranslationDictionary>
): Readonly<TranslationDictionary> {
  if (localeTranslations === englishDictionary || Object.keys(localeTranslations).length === 0) {
    return englishDictionary;
  }
  return freezeDictionary({ ...englishDictionary, ...localeTranslations }, true);
}

export async function loadTranslations(
  _locale: string,
  _ns: string
): Promise<Readonly<TranslationDictionary>> {
  const locale = resolveLocale(_locale);
  const cached = mergedCache.get(locale);
  if (cached) return cached;

  const localeDictionary = await loadDictionary(locale);
  const existing = mergedCache.get(locale);
  if (existing) return existing;

  const merged = mergeWithEnglishFallback(localeDictionary);
  mergedCache.set(locale, merged);
  return merged;
}

export const getTranslation = async (locale: string, ns: string): Promise<TFunction> => {
  const resources = await loadTranslations(locale, ns);
  const instance = createInstance();
  await instance.init({
    lng: locale,
    resources: { [locale]: { [ns]: resources } },
    fallbackLng: "en",
    initImmediate: false,
  });
  return instance.getFixedT(locale, ns);
};
