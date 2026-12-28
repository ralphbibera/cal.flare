type RequestSlot = 0 | 1;
type RouteKind = "embed" | "pages";
type RequestedLocale = "en" | "de" | "zh" | "xx";
type DictionaryLocale = "en" | "de" | "zh-CN";
type InterfaceLanguage = "none" | "en" | "de";
type Phase = "idle" | "ssrReady" | "hydrated" | "bundleReplaced";

interface Dictionary {
  readonly welcome: string;
  readonly nestedAudit: string;
  readonly frozen: boolean;
}

interface RequestState {
  phase: Phase;
  route: RouteKind;
  requestLocale: RequestedLocale;
  interfaceLanguage: InterfaceLanguage;
  usedCustomProvider: boolean;
  ssrLocale: RequestedLocale;
  ssrDict: Dictionary | null;
  clientLocale: RequestedLocale;
  clientDict: Dictionary | null;
  fallbackDict: Dictionary | null;
}

const ENGLISH_DICT: Dictionary = { welcome: "Welcome", nestedAudit: "Booked", frozen: true };
const GERMAN_DICT: Dictionary = { welcome: "Willkommen", nestedAudit: "Gebucht", frozen: true };
const CHINESE_DICT: Dictionary = { welcome: "Huanying", nestedAudit: "Yuyue", frozen: true };
const EMPTY_DICT: Dictionary = { welcome: "", nestedAudit: "", frozen: true };
const CORRUPTED_DICT: Dictionary = { welcome: "CORRUPTED", nestedAudit: "CORRUPTED", frozen: false };

function expectedDictionary(locale: DictionaryLocale): Dictionary {
  if (locale === "de") return GERMAN_DICT;
  if (locale === "zh-CN") return CHINESE_DICT;
  return ENGLISH_DICT;
}

function resolveRawDictionary(locale: RequestedLocale): Dictionary {
  if (locale === "en") return ENGLISH_DICT;
  if (locale === "de") return GERMAN_DICT;
  return EMPTY_DICT;
}

function resolveEffectiveDict(locale: RequestedLocale): Dictionary {
  if (locale === "de") return GERMAN_DICT;
  if (locale === "zh") return CHINESE_DICT;
  return ENGLISH_DICT;
}

function dictsEqual(a: Dictionary, b: Dictionary): boolean {
  return a.welcome === b.welcome && a.nestedAudit === b.nestedAudit && a.frozen === b.frozen;
}

function makeIdleRequest(): RequestState {
  return {
    phase: "idle",
    route: "embed",
    requestLocale: "en",
    interfaceLanguage: "none",
    usedCustomProvider: false,
    ssrLocale: "en",
    ssrDict: null,
    clientLocale: "en",
    clientDict: null,
    fallbackDict: null,
  };
}

// Mirrors packages/i18n/resources.ts: frozen dictionary cache shared across concurrent requests.
const resourceCache: Record<DictionaryLocale, Dictionary | null> = {
  en: ENGLISH_DICT,
  de: null,
  "zh-CN": null,
};

const requests: [RequestState, RequestState] = [makeIdleRequest(), makeIdleRequest()];

function loadCachedDictionary(locale: DictionaryLocale): Dictionary {
  const cached = resourceCache[locale];
  if (cached !== null) return cached;
  const loaded = expectedDictionary(locale);
  resourceCache[locale] = loaded;
  return loaded;
}

function loadPagesEffectiveEntry(locale: RequestedLocale): Dictionary {
  const raw = locale === "en" || locale === "de" ? loadCachedDictionary(locale) : EMPTY_DICT;
  if (raw.welcome !== "") return raw;
  return locale === "zh" ? loadCachedDictionary("zh-CN") : loadCachedDictionary("en");
}

function toDictionaryLocale(locale: RequestedLocale): DictionaryLocale {
  if (locale === "de") return "de";
  if (locale === "zh") return "zh-CN";
  return "en";
}

export const startEmbedRequest = (
  slot: RequestSlot,
  requestLocale: RequestedLocale,
  interfaceLanguage: InterfaceLanguage
): void => {
  if (requests[slot].phase !== "idle") return;
  if (slot === 1 && requests[0].phase === "idle") return; // Symmetry breaking.
  const shouldUseCustom = interfaceLanguage !== "none" && interfaceLanguage !== requestLocale;
  const ssrLocale = shouldUseCustom ? interfaceLanguage : requestLocale;
  const ssrDict = loadCachedDictionary(toDictionaryLocale(ssrLocale));
  requests[slot] = {
    phase: "ssrReady",
    route: "embed",
    requestLocale,
    interfaceLanguage,
    usedCustomProvider: shouldUseCustom,
    ssrLocale,
    ssrDict,
    clientLocale: ssrLocale,
    clientDict: null,
    fallbackDict: null,
  };
};

export const startPagesRequest = (slot: RequestSlot, requestLocale: RequestedLocale): void => {
  if (requests[slot].phase !== "idle") return;
  if (slot === 1 && requests[0].phase === "idle") return;

  // getServerTranslations always includes "en" and maps "zh" -> "zh-CN" without structuredClone.
  const fallbackDict = loadCachedDictionary("en");
  const ssrDict = loadPagesEffectiveEntry(requestLocale);

  requests[slot] = {
    phase: "ssrReady",
    route: "pages",
    requestLocale,
    interfaceLanguage: "none",
    usedCustomProvider: false,
    ssrLocale: requestLocale,
    ssrDict,
    clientLocale: requestLocale,
    clientDict: null,
    fallbackDict,
  };
};

export const hydrateClient = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "ssrReady" || req.ssrDict === null) return;

  req.clientLocale = req.ssrLocale;
  req.clientDict = req.ssrDict;
  req.phase = "hydrated";
};

export const attemptCacheMutation = (locale: DictionaryLocale): void => {
  const entry = resourceCache[locale];
  if (entry === null || entry.frozen) return;
  resourceCache[locale] = CORRUPTED_DICT;
};

export const attemptRequestDictMutation = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.ssrDict !== null && !req.ssrDict.frozen) req.ssrDict = CORRUPTED_DICT;
  if (req.fallbackDict !== null && !req.fallbackDict.frozen) req.fallbackDict = CORRUPTED_DICT;
};

export const replaceClientBundle = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "hydrated" || req.clientDict === null) return;

  // addResourceBundle(deep=false, overwrite=true) swaps the root reference without touching frozen dicts.
  req.clientDict = { ...req.clientDict, welcome: "Overridden", frozen: false };
  req.phase = "bundleReplaced";
};

export const finishRequest = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "hydrated" && req.phase !== "bundleReplaced") return;
  requests[slot] = makeIdleRequest();
};

export const frozenDictionariesNeverMutateAcrossRequests = (): boolean => {
  const locales: DictionaryLocale[] = ["en", "de", "zh-CN"];
  for (const locale of locales) {
    const entry = resourceCache[locale];
    if (locale === "en" && entry === null) return false;
    if (entry !== null && (!entry.frozen || !dictsEqual(entry, expectedDictionary(locale)))) return false;
  }
  for (const req of requests) {
    if (req.ssrDict !== null && !req.ssrDict.frozen) return false;
    if (
      req.fallbackDict !== null &&
      (!req.fallbackDict.frozen || !dictsEqual(req.fallbackDict, ENGLISH_DICT))
    ) {
      return false;
    }
    if (req.phase === "ssrReady" || req.phase === "hydrated") {
      const expected = resolveEffectiveDict(req.ssrLocale);
      if (req.ssrDict === null || !dictsEqual(req.ssrDict, expected)) return false;
    }
  }
  return true;
};

export const embedAndPagesHydrateWithoutMismatch = (): boolean => {
  for (const req of requests) {
    if (req.phase !== "ssrReady" && req.phase !== "hydrated") continue;
    if (req.route === "embed") {
      const shouldUseCustom = req.interfaceLanguage !== "none" && req.interfaceLanguage !== req.requestLocale;
      if (req.usedCustomProvider !== shouldUseCustom) return false;
      const expectedLocale = shouldUseCustom ? req.interfaceLanguage : req.requestLocale;
      if (req.ssrLocale !== expectedLocale) return false;
    } else {
      if (req.usedCustomProvider || req.ssrLocale !== req.requestLocale) return false;
      if (req.fallbackDict === null || !dictsEqual(req.fallbackDict, ENGLISH_DICT)) return false;
      const raw = resolveRawDictionary(req.requestLocale);
      if (req.requestLocale === "de" && !dictsEqual(raw, GERMAN_DICT)) return false;
    }
    if (req.phase === "hydrated") {
      if (req.ssrDict === null || req.clientDict === null) return false;
      if (req.clientLocale !== req.ssrLocale || !dictsEqual(req.clientDict, req.ssrDict)) return false;
    }
  }
  return true;
};
