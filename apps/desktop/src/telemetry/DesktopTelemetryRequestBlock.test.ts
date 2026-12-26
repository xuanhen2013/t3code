import type * as Electron from "electron";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";

const onBeforeRequest = vi.hoisted(() =>
  vi.fn<
    (
      filter: Electron.WebRequestFilter,
      listener: (
        details: Electron.OnBeforeRequestListenerDetails,
        callback: (response: Electron.CallbackResponse) => void,
      ) => void,
    ) => void
  >(),
);
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Electron request interception has no in-process session outside the app.
vi.mock("electron", () => ({
  session: { defaultSession: { webRequest: { onBeforeRequest } } },
}));

import { install } from "./DesktopTelemetryRequestBlock.ts";

it.effect("blocks product analytics hosts without intercepting a user's OTLP endpoint", () =>
  Effect.gen(function* () {
    onBeforeRequest.mockClear();
    yield* install;
    expect(onBeforeRequest).toHaveBeenCalledOnce();
    const [filter, listener] = onBeforeRequest.mock.calls[0]!;
    expect(filter.urls).toEqual([
      "*://ingest.t3.codes/*",
      "*://posthog.com/*",
      "*://*.posthog.com/*",
      "*://axiom.co/*",
      "*://*.axiom.co/*",
      "*://clerk-telemetry.com/*",
      "*://*.clerk-telemetry.com/*",
    ]);
    expect(filter.urls).not.toContain("*://collector.example.com/*");
    const respond = vi.fn();
    listener(
      {
        id: 1,
        url: "https://us.posthog.com/e/",
        method: "POST",
        resourceType: "xhr",
        referrer: "",
        timestamp: 0,
        uploadData: [],
      },
      respond,
    );
    expect(respond).toHaveBeenCalledWith({ cancel: true });
  }),
);
