import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const CapabilityId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{1,31}$/),
);
export type CapabilityId = typeof CapabilityId.Type;

export const STOCK_CAPABILITY_IDS = [
  "research",
  "architect",
  "coder",
  "tester",
  "reviewer",
] as const;

export const CapabilityProfile = Schema.Struct({
  label: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  primary: Schema.NullOr(ModelSelection),
  fallbacks: Schema.Array(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  workspace: Schema.Literals(["isolated", "shared"]),
  writePolicy: Schema.Literals(["allow", "reject-changes"]),
  allowedPaths: Schema.Array(TrimmedNonEmptyString),
  tools: Schema.Struct({
    browser: Schema.Boolean,
    device: Schema.Boolean,
    delegate: Schema.Boolean,
  }),
  instructions: Schema.optionalKey(Schema.String),
});
export type CapabilityProfile = typeof CapabilityProfile.Type;

export const CapabilityProfileProjectOverrides = Schema.Record(
  CapabilityId,
  Schema.NullOr(CapabilityProfile),
);
export type CapabilityProfileProjectOverrides = typeof CapabilityProfileProjectOverrides.Type;

export const CapabilityEnforcementTier = Schema.Literals([
  "server_enforced",
  "provider_enforced",
  "post_run_audit",
  "advisory_prompt",
]);
export type CapabilityEnforcementTier = typeof CapabilityEnforcementTier.Type;

export const CapabilityHealthStatus = Schema.Literals([
  "ready",
  "provider_disabled",
  "unauthenticated",
  "provider_error",
  "model_unavailable",
  "fallback_active",
  "no_runnable_model",
]);
export type CapabilityHealthStatus = typeof CapabilityHealthStatus.Type;
