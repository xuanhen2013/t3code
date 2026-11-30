import type { AntigravitySettings, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const QuotaBucket = Schema.Struct({
  remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
  disabled: Schema.optional(Schema.Boolean),
});
const decodeQuotaBucket = Schema.decodeUnknownOption(QuotaBucket);
const decodeStatusLineQuota = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const quotaWindows = new Map<
  string,
  {
    readonly kind: ServerProviderUsageWindow["kind"];
    readonly duration: number;
    readonly label: string;
  }
>([
  ["5h", { kind: "session", duration: 300, label: "5-hour" }],
  ["weekly", { kind: "weekly", duration: 10080, label: "Weekly" }],
]);
const quotaGroups = new Map([
  ["gemini", "Gemini models"],
  ["3p", "Claude and GPT models"],
]);

function signInRequired(checkedAt: string) {
  return makeUnavailableUsageLimits({
    checkedAt,
    reason: "unsupported",
    message: "Sign in to this Antigravity instance to see its limits.",
  });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* <
  E,
>(input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly readQuota: Effect.Effect<string | null | undefined, E>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "antigravity-oauth-token");

  const read = Effect.fn("AntigravityUsageProbe.read")(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    if (!(yield* fs.exists(tokenPath))) {
      return signInRequired(checkedAt);
    }

    const output = yield* input.readQuota;
    const refreshedAt = DateTime.formatIso(yield* DateTime.now);
    if (output === null) return signInRequired(refreshedAt);
    if (output === undefined) {
      return makeUnavailableUsageLimits({
        checkedAt: refreshedAt,
        reason: "unsupported",
        message: "Update Antigravity to see its usage limits.",
      });
    }
    const quota = yield* decodeStatusLineQuota(output);
    const windows: ServerProviderUsageWindow[] = [];
    for (const [id, data] of Object.entries(quota)) {
      const bucket = Option.getOrUndefined(decodeQuotaBucket(data));
      if (!id || !bucket || bucket.disabled) continue;
      const remaining = bucket.remaining_fraction;
      if (remaining == null || !(remaining >= 0 && remaining <= 1)) continue;
      const separator = id.lastIndexOf("-");
      const group = quotaGroups.get(id.slice(0, separator));
      const window = quotaWindows.get(id.slice(separator + 1));
      const reset = bucket.reset_time ? DateTime.make(bucket.reset_time) : Option.none();
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id,
        label: group && window ? `${group} · ${window.label}` : id,
        kind: window?.kind ?? "other",
        usedPercent: (1 - remaining) * 100,
        ...(window && { windowDurationMins: window.duration }),
        ...(resetsAt && { resetsAt }),
      });
    }

    return windows.length > 0
      ? makeUsageLimits({ checkedAt: refreshedAt, windows })
      : makeUnavailableUsageLimits({
          checkedAt: refreshedAt,
          reason: "probeFailed",
          message: "Antigravity CLI did not report any usable quota windows.",
        });
  });

  const [probe, clear] = yield* Effect.cachedInvalidateWithTTL(
    read().pipe(
      Effect.timeout("20 seconds"),
      Effect.catch(() =>
        DateTime.now.pipe(
          Effect.map((now) =>
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: "Could not read limits from the Antigravity CLI.",
            }),
          ),
        ),
      ),
    ),
    "1 minute",
  );
  return { probe, clear };
});
