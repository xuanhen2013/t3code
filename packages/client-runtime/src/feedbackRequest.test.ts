import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig, ServerTelemetryStatus } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { supportsLocalFeedback } from "./feedbackRequest.ts";

const noTelemetryLock: ServerTelemetryStatus = {
  configuredTier: "full",
  effectiveTier: "off",
  lockedBy: "environment",
  lockDetail: "no-telemetry",
};

function config(
  agentFeedback: boolean | undefined,
  telemetry: ServerTelemetryStatus | undefined,
): Pick<ServerConfig, "environment" | "observability"> {
  return {
    environment: {
      environmentId: EnvironmentId.make("feedback-host"),
      label: "Feedback host",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.18",
      capabilities: {
        repositoryIdentity: true,
        ...(agentFeedback === undefined ? {} : { agentFeedback }),
      },
    },
    observability: {
      logsDirectoryPath: "/tmp/feedback-host/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
      ...(telemetry === undefined ? {} : { telemetry }),
    },
  };
}

describe("supportsLocalFeedback", () => {
  it.each(["off", "minimal", "full"] as const)(
    "allows an explicitly no-telemetry-locked host with configured tier %s",
    (configuredTier) => {
      expect(supportsLocalFeedback(config(true, { ...noTelemetryLock, configuredTier }))).toBe(
        true,
      );
    },
  );

  it.each([
    ["unknown config", undefined],
    ["null config", null],
    ["missing feedback capability", config(undefined, noTelemetryLock)],
    ["disabled feedback capability", config(false, noTelemetryLock)],
    ["missing telemetry status", config(true, undefined)],
    ["an unlocked opt-out", config(true, { configuredTier: "off", effectiveTier: "off" })],
    [
      "the no-telemetry detail without a lock source",
      config(true, { configuredTier: "off", effectiveTier: "off", lockDetail: "no-telemetry" }),
    ],
    [
      "a managed policy lock with the same detail",
      config(true, { ...noTelemetryLock, lockedBy: "managed_policy" }),
    ],
    [
      "an environment lock without its detail",
      config(true, { configuredTier: "full", effectiveTier: "off", lockedBy: "environment" }),
    ],
    ["another environment lock", config(true, { ...noTelemetryLock, lockDetail: "DO_NOT_TRACK" })],
    [
      "a similar but different environment lock",
      config(true, { ...noTelemetryLock, lockDetail: "no-telemetry-other" }),
    ],
    ["minimal effective tier", config(true, { ...noTelemetryLock, effectiveTier: "minimal" })],
    [
      "full effective tier even while telemetry is paused",
      config(true, { ...noTelemetryLock, effectiveTier: "full", paused: true }),
    ],
  ])("rejects %s", (_, host) => {
    expect(supportsLocalFeedback(host)).toBe(false);
  });
});
