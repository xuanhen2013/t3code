import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService", (it) => {
  it.effect("never sends or persists an identity, even when full telemetry is forced on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-analytics-disabled-" });
      const requests: Array<string> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }),
      );
      const environment = {
        T3CODE_TELEMETRY_ENABLED: "true",
        T3CODE_TELEMETRY_TIER: "full",
        T3CODE_TELEMETRY_HOST: "http://localhost",
        T3CODE_POSTHOG_KEY: "test-key",
        T3CODE_POSTHOG_HOST: "http://localhost",
      };
      const layer = AnalyticsService.layer.pipe(
        Layer.provideMerge(ServerConfig.ServerConfig.layerTest(process.cwd(), home)),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, environment),
            Layer.succeed(HostProcess.HomeDirectory, home),
            Layer.succeed(HttpClient.HttpClient, client),
            ManagedPolicy.layerTest(),
            ServerSettings.layerTest({ telemetryTier: "full" }),
            ConfigProvider.layer(ConfigProvider.fromEnvRecord(environment)),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        const { anonymousIdPath } = yield* ServerConfig.ServerConfig;
        assert.isFalse(yield* fs.exists(anonymousIdPath));
        assert.deepInclude(yield* analytics.status, {
          configuredTier: "off",
          effectiveTier: "off",
          lockedBy: "environment",
          lockDetail: "no-telemetry",
        });
        for (const tier of ["minimal", "full"] as const) {
          const error = yield* Effect.flip(analytics.setTier({ tier, raise: true }));
          assert.equal(error._tag, "TelemetryLockedError");
        }
        assert.isFalse(yield* analytics.record("server.boot.heartbeat", { threadCount: 1 }));
        for (const tool of ["t3_thread_read", "t3_thread_send", "html_preview", "html_render"]) {
          for (const delivery of ["local", "linked"]) {
            assert.isFalse(
              yield* analytics.record("mcp.tool.invoked", {
                tool,
                callerProvider: "codex",
                delivery,
                outcome: "ok",
              }),
            );
          }
        }
        for (const callerOrigin of ["cli", "linked", "mcp_client"]) {
          assert.isFalse(
            yield* analytics.record("mcp.tool.invoked", {
              tool: "t3_thread_read",
              callerProvider: "unknown",
              callerOrigin,
              delivery: "local",
              outcome: "thread_not_found",
            }),
          );
        }
        assert.isFalse(yield* analytics.record("agent.feedback", { expected: "private text" }));
        assert.isFalse(
          yield* analytics.recordError({ runtime: "server", source: "defect", errorTag: "Error" }),
        );
        yield* analytics.recordOwners([{ source: "device", ownerId: "a".repeat(64) }], "client");
        yield* Effect.scoped(
          analytics.watchOwners([{ source: "connect", ownerId: "b".repeat(64) }], "server"),
        );
        yield* analytics.flush;
        assert.isFalse(yield* fs.exists(anonymousIdPath));
      }).pipe(Effect.provide(layer));

      assert.deepEqual(requests, []);
    }),
  );
});
