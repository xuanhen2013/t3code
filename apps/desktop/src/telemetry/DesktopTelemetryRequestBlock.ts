import * as Effect from "effect/Effect";
import { session } from "electron";

export const install = Effect.sync(() => {
  // Browser previews manage request routing in their own session partitions.
  session.defaultSession.webRequest.onBeforeRequest(
    {
      urls: [
        "*://ingest.t3.codes/*",
        "*://posthog.com/*",
        "*://*.posthog.com/*",
        "*://axiom.co/*",
        "*://*.axiom.co/*",
        "*://clerk-telemetry.com/*",
        "*://*.clerk-telemetry.com/*",
      ],
    },
    (_details, respond) => respond({ cancel: true }),
  );
});
