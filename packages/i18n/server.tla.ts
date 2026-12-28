type RequestSlot = 0 | 1;
type RequestedLocale = "en" | "fr" | "zh" | "zh-CN" | "xx";
type CanonicalLocale = "en" | "fr" | "zh-CN";
type InterfaceLanguage = "none" | "en" | "fr" | "zh-CN";
type Phase =
  | "idle"
  | "loadingLayout"
  | "layoutReady"
  | "loadingCustom"
  | "ssrRendered"
  | "hydrated"
  | "switched";

interface Dictionary {
  readonly welcome: string;
  readonly fallbackOnly: string;
  readonly nestedAudit: string;
  readonly frozen: boolean;
}

interface RequestState {
  phase: Phase;
  requestLocale: RequestedLocale;
  interfaceLanguage: InterfaceLanguage;
  layoutDict: Dictionary | null;
  customDict: Dictionary | null;
  usedCustomProvider: boolean;
  ssrLocale: RequestedLocale;
  clientLocale: RequestedLocale;
  clientDict: Dictionary | null;
}

const ENGLISH_DICT: Dictionary = {
  welcome: "Welcome",
  fallbackOnly: "Busy",
  nestedAudit: "Booked",
  frozen: true,
};
const CORRUPTED_DICT: Dictionary = {
  welcome: "CORRUPTED",
  fallbackOnly: "",
  nestedAudit: "CORRUPTED",
  frozen: false,
};

function resolveLocale(locale: RequestedLocale): CanonicalLocale {
  if (locale === "zh" || locale === "zh-CN") return "zh-CN";
  return locale === "fr" ? "fr" : "en";
}

function mergeWithEnglishFallback(canonical: CanonicalLocale): Dictionary {
  if (canonical === "en") return ENGLISH_DICT;
  if (canonical === "fr") {
    return {
      welcome: "Bienvenue",
      fallbackOnly: ENGLISH_DICT.fallbackOnly,
      nestedAudit: "Reserve",
      frozen: true,
    };
  }
  return {
    welcome: "Huanying",
    fallbackOnly: ENGLISH_DICT.fallbackOnly,
    nestedAudit: ENGLISH_DICT.nestedAudit,
    frozen: true,
  };
}

function dictsEqual(a: Dictionary, b: Dictionary): boolean {
  return (
    a.welcome === b.welcome &&
    a.fallbackOnly === b.fallbackOnly &&
    a.nestedAudit === b.nestedAudit &&
    a.frozen === b.frozen
  );
}

function effectiveSsrDict(req: RequestState): Dictionary | null {
  return req.usedCustomProvider ? req.customDict : req.layoutDict;
}

function makeIdleRequest(): RequestState {
  return {
    phase: "idle",
    requestLocale: "en",
    interfaceLanguage: "none",
    layoutDict: null,
    customDict: null,
    usedCustomProvider: false,
    ssrLocale: "en",
    clientLocale: "en",
    clientDict: null,
  };
}

const mergedCache: Record<CanonicalLocale, Dictionary | null> = { en: ENGLISH_DICT, fr: null, "zh-CN": null };
const requests: [RequestState, RequestState] = [makeIdleRequest(), makeIdleRequest()];

function getOrPopulateCache(canonical: CanonicalLocale): Dictionary {
  const existing = mergedCache[canonical];
  if (existing !== null) return existing;
  const merged = mergeWithEnglishFallback(canonical);
  mergedCache[canonical] = merged;
  return merged;
}

export const startLayoutLoad = (slot: RequestSlot, requestLocale: RequestedLocale): void => {
  const req = requests[slot];
  if (req.phase !== "idle") return;
  // Symmetry breaking: identical request slots start slot 0 before slot 1 when both are idle.
  if (slot === 1 && requests[0].phase === "idle") return;

  const cached = mergedCache[resolveLocale(requestLocale)];
  requests[slot] = {
    ...makeIdleRequest(),
    phase: cached !== null ? "layoutReady" : "loadingLayout",
    requestLocale,
    layoutDict: cached,
    ssrLocale: requestLocale,
    clientLocale: requestLocale,
  };
};

export const completeLayoutLoad = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "loadingLayout") return;
  req.layoutDict = getOrPopulateCache(resolveLocale(req.requestLocale));
  req.phase = "layoutReady";
};

export const failLayoutLoad = (slot: RequestSlot): void => {
  if (requests[slot].phase !== "loadingLayout") return;
  requests[slot] = makeIdleRequest();
};

export const renderBookingPage = (slot: RequestSlot, interfaceLanguage: InterfaceLanguage): void => {
  const req = requests[slot];
  if (req.phase !== "layoutReady" || req.layoutDict === null) return;

  req.interfaceLanguage = interfaceLanguage;
  if (interfaceLanguage === "none" || interfaceLanguage === req.requestLocale) {
    req.usedCustomProvider = false;
    req.customDict = null;
    req.ssrLocale = req.requestLocale;
    req.phase = "ssrRendered";
    return;
  }

  const cached = mergedCache[resolveLocale(interfaceLanguage)];
  req.usedCustomProvider = true;
  req.customDict = cached;
  if (cached !== null) {
    req.ssrLocale = interfaceLanguage;
    req.phase = "ssrRendered";
    return;
  }
  req.phase = "loadingCustom";
};

export const completeCustomLoad = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "loadingCustom" || req.interfaceLanguage === "none") return;
  req.customDict = getOrPopulateCache(resolveLocale(req.interfaceLanguage));
  req.ssrLocale = req.interfaceLanguage;
  req.phase = "ssrRendered";
};

export const failCustomLoad = (slot: RequestSlot): void => {
  if (requests[slot].phase !== "loadingCustom") return;
  requests[slot] = makeIdleRequest();
};

export const hydrateClient = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "ssrRendered") return;
  const useCustom = req.usedCustomProvider && req.interfaceLanguage !== "none";
  req.clientLocale =
    useCustom && req.interfaceLanguage !== "none" ? req.interfaceLanguage : req.requestLocale;
  req.clientDict = useCustom ? req.customDict : req.layoutDict;
  req.phase = "hydrated";
};

export const attemptCacheMutation = (canonical: CanonicalLocale): void => {
  const entry = mergedCache[canonical];
  if (entry === null || entry.frozen) return;
  mergedCache[canonical] = CORRUPTED_DICT;
};

export const attemptRequestDictMutation = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.layoutDict !== null && !req.layoutDict.frozen) req.layoutDict = CORRUPTED_DICT;
  if (req.customDict !== null && !req.customDict.frozen) req.customDict = CORRUPTED_DICT;
};

export const replaceProviderBundle = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "hydrated" || req.clientDict === null) return;
  requests[slot] = {
    ...makeIdleRequest(),
    phase: "switched",
    clientLocale: req.clientLocale,
    clientDict: { ...req.clientDict, welcome: "Overridden", frozen: false },
  };
};

export const switchClientLocale = (slot: RequestSlot, nextLocale: CanonicalLocale): void => {
  const req = requests[slot];
  if (req.phase !== "hydrated" || req.clientLocale === nextLocale) return;
  requests[slot] = {
    ...makeIdleRequest(),
    phase: "switched",
    clientLocale: nextLocale,
    clientDict: mergedCache[nextLocale] ?? mergeWithEnglishFallback(nextLocale),
  };
};

export const finishRequest = (slot: RequestSlot): void => {
  const req = requests[slot];
  if (req.phase !== "hydrated" && req.phase !== "switched") return;
  requests[slot] = makeIdleRequest();
};

export const cachedDictionariesAreImmutableAndUncontaminated = (): boolean => {
  const locales: CanonicalLocale[] = ["en", "fr", "zh-CN"];
  for (const locale of locales) {
    const entry = mergedCache[locale];
    if (locale === "en" && entry === null) return false;
    if (entry !== null && (!entry.frozen || !dictsEqual(entry, mergeWithEnglishFallback(locale))))
      return false;
  }
  for (const req of requests) {
    if (
      req.layoutDict !== null &&
      (!req.layoutDict.frozen ||
        !dictsEqual(req.layoutDict, mergeWithEnglishFallback(resolveLocale(req.requestLocale))))
    ) {
      return false;
    }
    if (req.customDict !== null) {
      if (req.interfaceLanguage === "none") return false;
      if (
        !req.customDict.frozen ||
        !dictsEqual(req.customDict, mergeWithEnglishFallback(resolveLocale(req.interfaceLanguage)))
      ) {
        return false;
      }
    }
    const ssrDict = effectiveSsrDict(req);
    if (
      (req.phase === "ssrRendered" || req.phase === "hydrated") &&
      ssrDict !== null &&
      (!ssrDict.frozen || !dictsEqual(ssrDict, mergeWithEnglishFallback(resolveLocale(req.ssrLocale))))
    ) {
      return false;
    }
  }
  return true;
};

export const englishFallbackKeysAlwaysPresent = (): boolean => {
  const allDicts: (Dictionary | null)[] = [mergedCache.en, mergedCache.fr, mergedCache["zh-CN"]];
  for (const req of requests) allDicts.push(req.layoutDict, req.customDict, req.clientDict);
  for (const dict of allDicts) {
    if (dict !== null && (dict.fallbackOnly !== "Busy" || dict.nestedAudit === "")) return false;
  }
  return true;
};

export const customProviderReusesLayoutIffMatchingWithoutHydrationMismatch = (): boolean => {
  for (const req of requests) {
    if (req.phase !== "ssrRendered" && req.phase !== "hydrated") continue;
    if (req.interfaceLanguage === "none") {
      if (req.usedCustomProvider || req.customDict !== null || req.ssrLocale !== req.requestLocale)
        return false;
    } else {
      const shouldUseCustom = req.interfaceLanguage !== req.requestLocale;
      if (req.usedCustomProvider !== shouldUseCustom) return false;
      if (shouldUseCustom ? req.customDict === null : req.customDict !== null) return false;
      if (req.ssrLocale !== req.interfaceLanguage) return false;
    }
    if (req.phase === "hydrated") {
      const ssrDict = effectiveSsrDict(req);
      if (ssrDict === null || req.clientDict === null) return false;
      if (req.clientLocale !== req.ssrLocale || !dictsEqual(req.clientDict, ssrDict)) return false;
    }
  }
  return true;
};
