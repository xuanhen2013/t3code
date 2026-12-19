import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as TeamService from "../../../team/TeamService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as TeamHandlers from "./handlers.ts";
import { TeamToolkit } from "./tools.ts";

const firstThread = ThreadId.make("thread:coordinator");
const otherThread = ThreadId.make("thread:other");
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "team-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "team-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const scope = (threadId: ThreadId | undefined): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:team"),
  requestNamespace: "session:team",
  thread:
    threadId === undefined
      ? undefined
      : {
          threadId,
          providerSessionId: "session:team",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
  client:
    threadId === undefined
      ? { sessionId: "outside", label: "Outside", access: "full-access" }
      : undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const proposalInput = {
  goal: "Ship the feature",
  reason: "The work has independent parts",
  suggestedCapabilities: ["coder", "tester"],
  estimatedPhases: 2,
  clientRequestId: "proposal-request",
};
const applyInput = {
  operation: "plan",
  expectedRevision: 7,
  clientRequestId: "plan-request",
  json: '{"phases":[]}',
};

const withTeam = <A, E, R>(
  test: Effect.Effect<A, E, R>,
  service: TeamService.TeamService["Service"],
) =>
  test.pipe(
    Effect.provide(
      McpHttpServer.toolkitRegistration(TeamToolkit, TeamHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.succeed(TeamService.TeamService, service)),
      ),
    ),
  );

const call = (
  name: string,
  args: { readonly [key: string]: Schema.Json },
  caller: McpInvocationContext.McpInvocationScope,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

it.effect(
  "creates only a pending proposal for the calling thread, even if acceptance is supplied",
  () =>
    Effect.gen(function* () {
      const calls: Array<{ kind: string; input: unknown }> = [];
      const service = TeamService.TeamService.of({
        propose: (input) =>
          Effect.sync(() => {
            calls.push({ kind: "propose", input });
            return {
              proposalId: "proposal-1",
              parentThreadId: input.threadId,
              goal: input.goal,
              reason: input.reason,
              suggestedCapabilities: input.suggestedCapabilities,
              estimatedPhases: input.estimatedPhases,
              status: "pending" as const,
              afterTurnItemId: null,
              anchorRunId: null,
              createdAt: "2026-11-20T00:00:00.000Z",
            };
          }),
        read: (input) => Effect.sync(() => (calls.push({ kind: "read", input }), {})),
        apply: (input) =>
          Effect.sync(
            () => (
              calls.push({ kind: "apply", input }),
              { revision: 8, seq: 4, status: "running" as const }
            ),
          ),
      });

      const result = yield* withTeam(
        call("t3_team_propose", proposalInput, scope(firstThread)),
        service,
      );
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.structuredContent ?? result.content)).toContain('"pending"');
      expect(calls).toEqual([
        { kind: "propose", input: { ...proposalInput, threadId: firstThread } },
      ]);

      yield* withTeam(
        call("t3_team_apply", { ...applyInput, operation: "accept" }, scope(firstThread)).pipe(
          Effect.exit,
        ),
        service,
      );
      expect(calls).toHaveLength(1);

      yield* withTeam(
        call(
          "t3_team_propose",
          {
            ...proposalInput,
            clientRequestId: "forged",
            decision: "accept",
            threadId: otherThread,
          },
          scope(firstThread),
        ).pipe(Effect.exit),
        service,
      );
      expect(calls.every(({ kind }) => kind === "propose")).toBe(true);
      expect(
        calls.every(({ input }) => (input as { threadId: ThreadId }).threadId === firstThread),
      ).toBe(true);
    }),
);

it.effect("reads and applies only as the calling thread and preserves the requested revision", () =>
  Effect.gen(function* () {
    const calls: Array<{ kind: string; input: unknown }> = [];
    const service = TeamService.TeamService.of({
      propose: () => Effect.die("unused"),
      read: (input) =>
        Effect.sync(
          () => (calls.push({ kind: "read", input }), { activeRun: null, proposals: [] }),
        ),
      apply: (input) =>
        Effect.sync(
          () => (
            calls.push({ kind: "apply", input }),
            { revision: 8, seq: 4, status: "running" as const }
          ),
        ),
    });
    yield* withTeam(
      Effect.gen(function* () {
        expect((yield* call("t3_team_read", {}, scope(firstThread))).isError).not.toBe(true);
        expect((yield* call("t3_team_read", {}, scope(otherThread))).isError).not.toBe(true);
        expect((yield* call("t3_team_apply", applyInput, scope(firstThread))).isError).not.toBe(
          true,
        );
        yield* call(
          "t3_team_apply",
          { ...applyInput, threadId: otherThread },
          scope(firstThread),
        ).pipe(Effect.exit);
      }),
      service,
    );
    expect(calls.slice(0, 3)).toEqual([
      { kind: "read", input: { threadId: firstThread } },
      { kind: "read", input: { threadId: otherThread } },
      { kind: "apply", input: { ...applyInput, threadId: firstThread } },
    ]);
    expect(
      calls
        .filter(({ kind }) => kind === "apply")
        .every(({ input }) => (input as { threadId: ThreadId }).threadId === firstThread),
    ).toBe(true);
  }),
);

it.effect("hides all team tools from outside clients and refuses direct handler calls too", () =>
  Effect.gen(function* () {
    let reached = false;
    const service = TeamService.TeamService.of({
      propose: () => Effect.sync(() => (reached = true)).pipe(Effect.andThen(Effect.die("unused"))),
      read: () => Effect.sync(() => (reached = true)).pipe(Effect.andThen(Effect.die("unused"))),
      apply: () => Effect.sync(() => (reached = true)).pipe(Effect.andThen(Effect.die("unused"))),
    });
    yield* withTeam(
      Effect.gen(function* () {
        for (const [name, args] of [
          ["t3_team_propose", proposalInput],
          ["t3_team_read", {}],
          ["t3_team_apply", applyInput],
        ] as const) {
          const error = yield* call(name, args, scope(undefined)).pipe(Effect.flip);
          expect(error.message).toContain(`Tool '${name}' not found`);
        }
      }),
      service,
    );

    const result = yield* Effect.gen(function* () {
      const toolkit = yield* TeamToolkit;
      return yield* toolkit.handle("t3_team_read", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(TeamHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(McpInvocationContext.McpInvocationContext, scope(undefined)),
              Layer.succeed(TeamService.TeamService, service),
              McpToolAccessTestkit.liveThreadsLayer,
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
    );
    expect(result).toMatchObject({ code: "thread_credential_required" });
    expect(reached).toBe(false);
  }),
);
