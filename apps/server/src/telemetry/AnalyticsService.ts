import {
  TelemetryLockedError,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
} from "@t3tools/contracts/server";
import { resolveTelemetryStatus } from "@t3tools/shared/otelEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError>;
    readonly flush: Effect.Effect<void>;
    readonly recordOwners: (
      owners: ReadonlyArray<unknown>,
      observedBy: "client" | "server",
    ) => Effect.Effect<void>;
    readonly watchOwners: (
      owners: ReadonlyArray<unknown>,
      observedBy: "client" | "server",
    ) => Effect.Effect<void>;
  }
>()("t3/telemetry/AnalyticsService") {}

const status = resolveTelemetryStatus({ env: {} });

// Keep wire compatibility without an identity, queue, transport or background workers.
export const layer = Layer.succeed(AnalyticsService, {
  status: Effect.succeed(status),
  statusChanges: Stream.succeed(status),
  record: Effect.fn("AnalyticsService.record")(() => Effect.succeed(false)),
  recordError: Effect.fn("AnalyticsService.recordError")(() => Effect.succeed(false)),
  setTier: Effect.fn("AnalyticsService.setTier")(() =>
    Effect.fail(new TelemetryLockedError(status)),
  ),
  flush: Effect.void,
  recordOwners: Effect.fn("AnalyticsService.recordOwners")(() => Effect.void),
  watchOwners: Effect.fn("AnalyticsService.watchOwners")(() => Effect.void),
});
