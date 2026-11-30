import type { TFunction } from "i18next";
import { createInstance } from "i18next";
import englishTranslations from "./locales/en/common.json";
import type { TranslationDictionary } from "./resources";
import { i18n, loadDictionary } from "./resources";

function freezeDictionary(
  dictionary: TranslationDictionary,
  cloneUnfrozenChildren: boolean = false
): Readonly<TranslationDictionary> {
  if (Object.isFrozen(dictionary)) return dictionary;
  for (const [key, value] of Object.entries(dictionary)) {
    if (typeof value !== "string" && !Object.isFrozen(value)) {
      if (cloneUnfrozenChildren) {
        dictionary[key] = freezeDictionary({ ...value }, true);
      } else {
        dictionary[key] = freezeDictionary(value, false);
      }
    }
  }
  return Object.freeze(dictionary);
}

const englishDictionary: Readonly<TranslationDictionary> = freezeDictionary(englishTranslations);
const mergedCache: Map<string, Readonly<TranslationDictionary>> = new Map([["en", englishDictionary]]);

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
  const requestedLocale = _locale === "zh" ? "zh-CN" : _locale;
  const locale = i18n.locales.includes(requestedLocale) ? requestedLocale : "en";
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
  });
  return instance.getFixedT(locale, ns);
};
