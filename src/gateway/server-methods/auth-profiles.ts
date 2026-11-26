import { upsertAuthProfileWithLock } from "../../agents/auth-profiles/profiles.js";
import { validateAuthProfilesUpsertParams } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const authProfilesHandlers: GatewayRequestHandlers = {
  "auth_profiles.upsert": async ({ params, respond }) => {
    if (
      !assertValidParams(params, validateAuthProfilesUpsertParams, "auth_profiles.upsert", respond)
    ) {
      return;
    }

    const typed = params;
    if (process.env.AILLIUM_GOVERNED_INFERENCE_URL &&
        (typed.credential.provider !== "google" || !typed.credential.key.startsWith("ati."))) {
      respond(false, undefined, { code: "INVALID_REQUEST", message: "A Core inference ticket is required" });
      return;
    }
    await upsertAuthProfileWithLock({
      profileId: typed.profileId,
      credential: {
        type: "api_key",
        provider: typed.credential.provider,
        key: typed.credential.key,
        ...(typed.credential.email ? { email: typed.credential.email } : {}),
        ...(typed.credential.metadata ? { metadata: typed.credential.metadata } : {}),
      },
    });

    respond(true, { ok: true, profileId: typed.profileId }, undefined);
  },
};
