import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WorkbenchResolveActionInput,
  type Opinion,
  type SpecBlock,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { control, finishAttempt, resolveAction, startWave } from "./WorkbenchEngine.ts";
import * as WorkbenchStore from "./WorkbenchStore.ts";
import { intersectLimits } from "./WorkbenchWorkers.ts";

const decodeResolveInput = Schema.decodeEffect(WorkbenchResolveActionInput);
const environmentId = EnvironmentId.make("environment:workbench");
const threadId = ThreadId.make("thread:workbench-engine");
const projectId = ProjectId.make("project:workbench-engine");
const resource = { threadId, projectId };
const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-workbench-engine-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const withStore = <A, E, R>(program: Effect.Effect<A, E, R | WorkbenchStore.WorkbenchStore>) =>
  program.pipe(Effect.provide(WorkbenchStore.layer), Effect.scoped);

const prepared = (count: number): Parameters<typeof startWave>[2] => ({
  habits: undefined,
  context: {
    cwd: "/home/user",
    packet: "",
    human: true,
    skills: [],
    grant: {
      runtimeMode: "approval-required",
      interactionMode: "default",
      tools: ["t3_spec_read", "t3_submit_output"],
    },
  },
  participants: Array.from({ length: count }, (_, index) => {
    const instanceId = ProviderInstanceId.make(`provider-${index}`);
    const model = `model-${index}`;
    return {
      model: { instanceId, model },
      modelIdentity: { instanceId, model, driver: "codex", confidence: "unknown" as const },
      readOnly: "no_tools" as const,
    };
  }),
});
const opinion = (option: string): Opinion => ({
  option,
  rationale: `Reason for ${option}`,
  claims: [],
  openQuestions: [],
});

describe("Workbench engine transitions", () => {
  it("freezes only blocks and citations actually included in the worker packet", () => {
    const at = "2026-11-01T00:00:00.000Z";
    const goal: SpecBlock = {
      blockId: "goal",
      kind: "goal",
      content: "Small",
      blockVersion: 1,
      lockedByHuman: true,
      order: 0,
      createdAt: at,
      updatedAt: at,
    };
    const evidence = (id: string, claim: string, order: number): SpecBlock => ({
      blockId: id,
      kind: "evidence",
      blockVersion: 1,
      lockedByHuman: false,
      order,
      createdAt: at,
      updatedAt: at,
      content: {
        claim,
        source: { kind: "artifact", artifactId: id },
        attemptId: "attempt",
        observedAt: at,
      },
    });
    const state: WorkbenchStore.State = {
      id: "new",
      at,
      attempts: [],
      actions: [],
      proposals: [],
      base: null,
      opinions: new Map(),
      spec: {
        id: "spec",
        ownerThreadId: threadId,
        projectId,
        title: "Feature",
        specRevision: 4,
        blocks: [
          goal,
          evidence("included", "中".repeat(2000), 1),
          evidence("excluded", "Hidden", 2),
        ],
      },
    };
    const result = startWave(
      state,
      { threadId, requestId: "probe", kind: "probe", intent: "Inspect" },
      prepared(1),
    );
    expect(result.wave?.input.reads).toEqual(["goal", "included"]);
    expect(result.wave?.input.blockVersions).toEqual({ goal: 1, included: 1 });
    expect(result.wave?.input.sourceRefs).toEqual([{ kind: "artifact", artifactId: "included" }]);
    expect(result.context?.packet).not.toContain("Hidden");
  });

  it("re-intersects parent, managed, dispatch and persisted limits without widening a retry", () => {
    expect(
      intersectLimits(
        { runtimeMode: "full-access", interactionMode: "default" },
        { runtimeMode: "auto", interactionMode: "plan" },
        "auto-accept-edits",
        { runtimeMode: "approval-required", interactionMode: "default" },
      ),
    ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
    expect(
      intersectLimits(
        { runtimeMode: "approval-required", interactionMode: "plan" },
        { runtimeMode: "full-access", interactionMode: "default" },
        "full-access",
        { runtimeMode: "auto", interactionMode: "default" },
      ),
    ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  });

  it.effect(
    "stops a unanimous Council after one round and requires a user decision to lock it",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* WorkbenchStore.WorkbenchStore;
          const started = yield* store.transact(resource, (state) =>
            startWave(
              state,
              { threadId, requestId: "council", kind: "council", intent: "Choose a cache" },
              prepared(2),
            ),
          );
          const waveId = started?.wave?.id;
          if (!waveId) throw new Error("Missing wave");
          const attempts = (yield* store.get(threadId)).attempts;
          for (const attempt of attempts) {
            yield* store.transact({ ...resource, waveId }, (state) =>
              finishAttempt(
                environmentId,
                state,
                {
                  threadId,
                  waveId,
                  attemptId: attempt.id,
                  generation: attempt.generation,
                  kind: "dispatch",
                },
                { kind: "opinion", value: opinion("Cache") },
              ),
            );
          }
          const waiting = yield* store.get(threadId);
          expect(waiting.attempts).toHaveLength(2);
          expect(waiting.waves[0]).toMatchObject({
            round: 1,
            status: "waiting",
            waitReasons: ["user_decision"],
            summary: { unanimous: true, minorityRefs: [] },
          });
          const action = waiting.actions[0];
          if (!action) throw new Error("Missing decision action");
          expect(action.kind).toBe("resolve_decision");
          const request = {
            ...action,
            threadId,
            requestId: "accept",
            decision: "accept" as const,
            option: "Cache",
          };
          const denied = yield* store
            .transact({ ...resource, waveId }, (state) =>
              resolveAction(environmentId, state, { ...request, digest: "a".repeat(64) }),
            )
            .pipe(Effect.flip);
          expect(denied).toMatchObject({ code: "forbidden" });
          yield* store.transact({ ...resource, waveId }, (state) =>
            resolveAction(environmentId, state, request),
          );
          const decided = yield* store.get(threadId);
          expect(decided.actions).toEqual([]);
          expect(decided.waves[0]?.status).toBe("succeeded");
          expect(decided.spec).toMatchObject({
            specRevision: 1,
            blocks: [
              {
                kind: "decision",
                lockedByHuman: true,
                content: { conclusion: "Cache", sourceWaveId: waveId },
              },
            ],
          });
        }),
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect("records a custom Council decision without attributing it to an opinion", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkbenchStore.WorkbenchStore;
        const started = yield* store.transact(resource, (state) =>
          startWave(
            state,
            { threadId, requestId: "council-custom", kind: "council", intent: "Choose a cache" },
            prepared(1),
          ),
        );
        const waveId = started?.wave?.id;
        if (!waveId) throw new Error("Missing wave");
        const attempt = (yield* store.get(threadId)).attempts[0];
        if (!attempt) throw new Error("Missing attempt");
        yield* store.transact({ ...resource, waveId }, (state) =>
          finishAttempt(
            environmentId,
            state,
            {
              threadId,
              waveId,
              attemptId: attempt.id,
              generation: attempt.generation,
              kind: "dispatch",
            },
            { kind: "opinion", value: opinion("Cache") },
          ),
        );
        const action = (yield* store.get(threadId)).actions[0];
        if (!action) throw new Error("Missing decision action");
        const request = yield* decodeResolveInput({
          ...action,
          threadId,
          requestId: "custom",
          decision: "accept",
          customDecision: "Use a queue",
          rationale: "Durable delivery",
        });
        expect(
          yield* store
            .transact({ ...resource, waveId }, (state) =>
              resolveAction(environmentId, state, { ...request, option: "Cache" }),
            )
            .pipe(Effect.flip),
        ).toMatchObject({ code: "invalid_request" });
        yield* store.transact({ ...resource, waveId }, (state) =>
          resolveAction(environmentId, state, request),
        );
        const decided = yield* store.get(threadId);
        const decision = decided.spec?.blocks.find((block) => block.kind === "decision");
        expect(decided.actions).toEqual([]);
        expect(decided.waves[0]?.status).toBe("succeeded");
        expect(decision).toMatchObject({
          lockedByHuman: true,
          content: {
            conclusion: "Use a queue",
            rationale: "Durable delivery",
            sourceWaveId: waveId,
          },
        });
        if (decision?.kind !== "decision") throw new Error("Missing decision");
        expect(decision.content).not.toHaveProperty("sourceRef");
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("retains minority opinions and missing participants in an independent diff audit", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkbenchStore.WorkbenchStore;
        const target = {
          kind: "diff" as const,
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
        };
        const body = "diff --git a/a.ts b/a.ts\n+const value = 1\n";
        const started = yield* store.transact(resource, (state) =>
          startWave(
            state,
            { threadId, requestId: "audit", kind: "council", intent: "Audit this diff", target },
            prepared(4),
            { body, target },
          ),
        );
        const waveId = started?.wave?.id;
        const artifactId = started?.wave?.artifactIds[0];
        if (!waveId || !artifactId) throw new Error("Missing audit or diff artifact");
        expect(started?.wave?.target).toEqual(target);
        expect(yield* store.readArtifact({ threadId, artifactId, kind: "diff" })).toMatchObject({
          text: body,
          eof: true,
        });
        expect(
          yield* store.readArtifact({ threadId, artifactId, kind: "evidence" }).pipe(Effect.flip),
        ).toMatchObject({ code: "not_found" });
        const attempts = (yield* store.get(threadId)).attempts;
        for (const [index, attempt] of attempts.entries()) {
          yield* store.transact({ ...resource, waveId }, (state) =>
            finishAttempt(
              environmentId,
              state,
              {
                threadId,
                waveId,
                attemptId: attempt.id,
                generation: attempt.generation,
                kind: "dispatch",
              },
              index === 3
                ? undefined
                : { kind: "opinion", value: opinion(index === 2 ? "Reject" : "Approve") },
              index === 3 ? "No response" : undefined,
            ),
          );
        }
        const result = yield* store.get(threadId);
        expect(result.waves[0]).toMatchObject({
          target,
          round: 1,
          status: "waiting",
          summary: {
            unanimous: false,
            options: [{ option: "Approve" }, { option: "Reject" }],
            minorityRefs: [`result-${attempts[2]?.id}`],
            participants: expect.arrayContaining([
              { slotId: "slot-4", attemptId: attempts[3]?.id, status: "missing" },
            ]),
          },
        });
        expect(result.spec?.blocks).toEqual([]);
        yield* store.transact({ ...resource, waveId }, (state) => {
          if (!state.wave) throw new Error("Missing audit wave");
          const next = control(
            state,
            {
              threadId,
              requestId: "next",
              waveId,
              expectedRevision: state.wave.revision,
              command: "next_round",
            },
            { runtimeMode: "approval-required", interactionMode: "default" },
          );
          const packet: unknown = JSON.parse(next.context!.packet);
          expect(packet).toMatchObject({
            intent: "Audit this diff",
            previous: [
              { option: "Approve", reasons: ["Reason for Approve"], responses: 2 },
              { option: "Reject", reasons: ["Reason for Reject"], responses: 1 },
            ],
          });
          expect(JSON.stringify(packet)).not.toContain(`result-${attempts[0]?.id}`);
          expect(JSON.stringify(packet)).not.toContain(body);
          return next;
        });
      }),
    ).pipe(Effect.provide(layerTest)),
  );
});
