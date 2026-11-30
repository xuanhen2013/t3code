import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

const quotaOutput = (remaining: number) =>
  JSON.stringify({
    "gemini-5h": { remaining_fraction: remaining, reset_time: "2026-11-26T14:00:00Z" },
    "gemini-weekly": { remaining_fraction: 0.75 },
    "3p-5h": { remaining_fraction: 0.5 },
    "3p-weekly": { remaining_fraction: 0.25 },
  });

const prepareProfile = Effect.fn("AntigravityUsageTest.prepareProfile")(function* (
  signedIn: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-quota-" });
  if (signedIn) {
    const appData = path.join(profile, "antigravity-acp");
    yield* fs.makeDirectory(appData);
    yield* fs.writeFileString(path.join(appData, "antigravity-oauth-token"), "test marker");
  }
  return profile;
});

it.layer(NodeServices.layer)("Antigravity CLI quotas", (it) => {
  it.effect("reads each profile's independent quota windows", () =>
    Effect.gen(function* () {
      const first = yield* makeAntigravityUsageProbe({
        profileDirectory: yield* prepareProfile(true),
        authMethod: "oauth-personal",
        readQuota: Effect.succeed(quotaOutput(0.25)),
      });
      const second = yield* makeAntigravityUsageProbe({
        profileDirectory: yield* prepareProfile(true),
        authMethod: "oauth-business",
        readQuota: Effect.succeed(quotaOutput(0.5)),
      });

      assert.deepEqual((yield* first.probe).windows, [
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude and GPT models · 5-hour",
          usedPercent: 50,
          windowDurationMins: 300,
        },
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini models · 5-hour",
          usedPercent: 75,
          resetsAt: "2026-11-26T14:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude and GPT models · Weekly",
          usedPercent: 75,
          windowDurationMins: 10080,
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini models · Weekly",
          usedPercent: 25,
          windowDurationMins: 10080,
        },
      ]);
      assert.equal(
        (yield* second.probe).windows.find((window) => window.id === "gemini-5h")?.usedPercent,
        50,
      );
    }),
  );

  it.effect("does not launch the CLI for an unsigned profile", () =>
    Effect.gen(function* () {
      const usage = yield* makeAntigravityUsageProbe({
        profileDirectory: yield* prepareProfile(false),
        authMethod: "oauth-personal",
        readQuota: Effect.die("A signed-out profile cannot fall back to the system account."),
      });
      assert.equal((yield* usage.probe).unavailable?.reason, "unsupported");
    }),
  );

  it.effect("ignores malformed and unusable buckets", () =>
    Effect.gen(function* () {
      const profile = yield* prepareProfile(true);
      for (const output of [
        "not json",
        "[]",
        JSON.stringify({
          "gemini-5h": null,
          "gemini-weekly": { remaining_fraction: "0.5" },
          "3p-5h": { remaining_fraction: 0.5, disabled: true },
          "3p-weekly": { remaining_fraction: 1.1 },
          negative: { remaining_fraction: -0.1 },
          missing: {},
        }),
      ]) {
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory: profile,
          authMethod: "oauth-personal",
          readQuota: Effect.succeed(output),
        });
        const result = yield* usage.probe;
        assert.equal(result.unavailable?.reason, "probeFailed");
        assert.deepEqual(result.windows, []);
      }

      const usage = yield* makeAntigravityUsageProbe({
        profileDirectory: profile,
        authMethod: "oauth-personal",
        readQuota: Effect.succeed(
          JSON.stringify({
            "gemini-5h": { remaining_fraction: 0, reset_time: "invalid" },
            "3p-weekly": { remaining_fraction: null },
            "new-model-custom": { remaining_fraction: 0.5 },
          }),
        ),
      });
      assert.deepEqual((yield* usage.probe).windows, [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini models · 5-hour",
          usedPercent: 100,
          windowDurationMins: 300,
        },
        { id: "new-model-custom", kind: "other", label: "new-model-custom", usedPercent: 50 },
      ]);
    }),
  );

  it.effect("discards previously cached quota when the CLI requires sign-in", () =>
    Effect.gen(function* () {
      const output = yield* Ref.make<string | null>(quotaOutput(0.25));
      const usage = yield* makeAntigravityUsageProbe({
        profileDirectory: yield* prepareProfile(true),
        authMethod: "oauth-personal",
        readQuota: Ref.get(output),
      });
      assert.lengthOf((yield* usage.probe).windows, 4);
      yield* Ref.set(output, null);
      yield* usage.clear;
      const signedOut = yield* usage.probe;
      assert.deepEqual(signedOut.windows, []);
      assert.equal(signedOut.unavailable?.reason, "unsupported");
      assert.include(signedOut.unavailable?.message ?? "", "Sign in");
    }),
  );
});
