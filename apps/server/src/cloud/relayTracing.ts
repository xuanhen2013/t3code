import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export const allowedFor = (
  env: Readonly<Record<string, string | undefined>>,
  _policy: ManagedPolicySummary | undefined,
  configuredTier?: TelemetryTier,
) => isRelayTracingEnabled(env, { configuredTier });

// Retain the upstream call shape without reading settings, watching tier changes, creating a
// process identifier, or constructing a second exporter alongside the user's own OTLP receiver.
export const relayLayer = <E, R>(
  _resource?: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  _savedTier?: (set: (tier: TelemetryTier) => void) => Effect.Effect<void, E, R>,
  _tracingConfig?: RelayTracing.RelayClientTracingConfig | null,
) => Layer.succeed(RelayTracing.RelayClientTracer, Option.none());

export const layerHeadlessRelayClient = relayLayer();
export const layerServerRelayBroker = relayLayer();
