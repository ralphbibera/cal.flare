import logger from "@calcom/lib/logger";
import type { AnalyticsService } from "@calcom/types/AnalyticsService";
import type { CredentialPayload } from "@calcom/types/Credential";
import { AnalyticsServiceMap } from "../analytics.services.generated";

const log = logger.getSubLogger({ prefix: ["AnalyticsManager"] });

export const getAnalyticsService = async ({
  credential,
}: {
  credential: CredentialPayload;
}): Promise<AnalyticsService | null> => {
  if (!credential || !credential.key) return null;
  const { type: analyticsType } = credential;

  const analyticsName = analyticsType.split("_")[0];

  // Reject inherited Object.prototype keys so they never invoke as thunks.
  const loadAnalyticsApp = Object.hasOwn(AnalyticsServiceMap, analyticsName)
    ? AnalyticsServiceMap[analyticsName as keyof typeof AnalyticsServiceMap]
    : undefined;

  if (typeof loadAnalyticsApp !== "function") {
    log.warn(`analytics app not implemented`);
    return null;
  }

  const analyticsApp = await loadAnalyticsApp();

  if (!analyticsApp) {
    log.warn(`analytics app not implemented`);
    return null;
  }

  const createAnalyticsService = analyticsApp.default;

  if (!createAnalyticsService || typeof createAnalyticsService !== "function") {
    log.warn(`analytics of type ${analyticsType} is not implemented`);
    return null;
  }

  return createAnalyticsService(credential);
};
