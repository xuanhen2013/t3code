// oxlint-disable effecttsgo/node-builtin-import -- The gate fixture coordinates real child processes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId, type TeamNodeState, type TeamSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import * as TeamGateRunner from "./TeamGateRunner.ts";
import * as TeamStore from "./TeamStore.ts";

const teamId = "gate-team";
const threadId = ThreadId.make("gate-parent");
const node: TeamNodeState = {
  status: "failed",
  childThreadId: null,
  resolvedModel: null,
  basedOnReqVersion: 1,
  stale: false,
  attempt: 1,
  reworkCount: 0,
  startedAt: null,
  completedAt: null,
};
const snapshot: TeamSnapshot = {
  teamId,
  parentThreadId: threadId,
  projectId: ProjectId.make("project"),
  status: "running",
  reqVersion: 1,
  revision: 1,
  seq: 0,
  ledger: {
    reqVersion: 1,
    goal: "Run gates",
    constraints: {},
    contracts: {},
    facts: {},
    stepArtifacts: {},
    amendments: [],
  },
  dag: { phases: [] },
  nodeStates: { worker: node },
  pendingWorkerRequests: [],
  pendingActions: [],
  integration: null,
  afterTurnItemId: null,
  anchorRunId: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  completedAt: null,
};

const baseLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-gate-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const layerTest = TeamArtifacts.layer.pipe(
  Layer.provideMerge(TeamStore.layer),
  Layer.provideMerge(baseLayer),
);
const withStore = <A, E, R>(program: Effect.Effect<A, E, R | TeamStore.TeamStore>) =>
  program.pipe(Effect.provide(TeamStore.layer), Effect.scoped);

const createRun = Effect.gen(function* () {
  const store = yield* TeamStore.TeamStore;
  yield* store.createRun({ snapshot, requestId: "start" });
});

describe("TeamGateRunner", () => {
  it.live("appends output to a readable artifact while the command is still running", () =>
    Effect.gen(function* () {
      yield* createRun;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const artifacts = yield* TeamArtifacts.TeamArtifacts;
      const cwd = NodePath.join(baseDir, "integration");
      NodeFS.mkdirSync(cwd);
      const releaseFile = NodePath.join(cwd, "release");
      const command = {
        executable: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs");
           const release = ${JSON.stringify(releaseFile)};
           const watcher = fs.watch(process.cwd(), () => {
             if (fs.existsSync(release)) {
               watcher.close();
               process.stdout.write("second line\\n");
             }
           });
           process.stdout.write("first line\\n");`,
        ],
        cwd: "integration" as const,
      };
      const nodeId = "streaming";
      const digest = TeamGateRunner.gateDigest({ teamId, nodeId, command, cwd });
      const observed: Array<{ text: string; outputBytes: number }> = [];
      let released = false;
      const gate = yield* TeamGateRunner.runGate({
        teamId,
        nodeId,
        attempt: 1,
        command,
        cwd,
        grants: [{ kind: "gate_command", digest }],
        artifacts,
        onProgress: (progress) =>
          Effect.gen(function* () {
            if (!released && progress.tailPreview.includes("first line\n")) {
              const page = yield* artifacts.read({ teamId, artifactId: progress.artifactId });
              observed.push({ text: page.text, outputBytes: progress.outputBytes });
              released = true;
              NodeFS.writeFileSync(releaseFile, "continue");
            }
          }).pipe(Effect.orDie),
      });

      assert.isTrue(released);
      assert.deepEqual(observed, [{ text: "first line\n", outputBytes: 11 }]);
      assert.equal(gate.exitCode, 0);
      assert.equal(gate.outputBytes, Buffer.byteLength("first line\nsecond line\n"));
      assert.include(gate.tailPreview, "second line\n");
      const artifact = yield* artifacts.read({ teamId, artifactId: gate.artifactId });
      assert.equal(artifact.text, "first line\nsecond line\n");
      assert.equal(artifact.totalBytes, gate.outputBytes);
      const tail = yield* artifacts.tail({ teamId, artifactId: gate.artifactId, byteLimit: 12 });
      assert.equal(tail.text, "second line\n");
      assert.isTrue(tail.eof);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("requires a matching command digest and records real failing exit codes", () =>
    Effect.gen(function* () {
      yield* createRun;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const artifacts = yield* TeamArtifacts.TeamArtifacts;
      const cwd = NodePath.join(baseDir, "integration");
      NodeFS.mkdirSync(cwd);
      const marker = NodePath.join(cwd, "ran");
      const command = {
        executable: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); process.stderr.write("failed\\n"); process.exitCode = 7;`,
        ],
        cwd: "integration" as const,
      };
      const nodeId = "failure";
      const digest = TeamGateRunner.gateDigest({ teamId, nodeId, command, cwd });
      const otherDigest = TeamGateRunner.gateDigest({
        teamId,
        nodeId,
        command,
        cwd: NodePath.join(baseDir, "other"),
      });
      assert.notEqual(digest, otherDigest);
      const run = (grants: ReadonlyArray<{ kind: "gate_command"; digest: string }>) =>
        TeamGateRunner.runGate({
          teamId,
          nodeId,
          attempt: 1,
          command,
          cwd,
          grants,
          artifacts,
          onProgress: () => Effect.void,
        });

      yield* run([]).pipe(Effect.flip);
      yield* run([{ kind: "gate_command", digest: otherDigest }]).pipe(Effect.flip);
      assert.isFalse(NodeFS.existsSync(marker));
      const gate = yield* run([{ kind: "gate_command", digest }]);
      assert.equal(NodeFS.readFileSync(marker, "utf8"), "ran");
      assert.equal(gate.exitCode, 7);
      assert.include(gate.tailPreview, "failed\n");
      const artifact = yield* artifacts.read({ teamId, artifactId: gate.artifactId });
      assert.equal(artifact.text, "failed\n");
      assert.equal(gate.outputBytes, Buffer.byteLength(artifact.text));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("enforces the rework cap using the count restored from the store", () =>
    Effect.gen(function* () {
      assert.isTrue(TeamGateRunner.canRework(0, 2));
      assert.isTrue(TeamGateRunner.canRework(1, 2));
      assert.isFalse(TeamGateRunner.canRework(2, 2));
      assert.isFalse(TeamGateRunner.canRework(0, 0));
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          yield* store.createRun({ snapshot, requestId: "start" });
          yield* store.commit({
            threadId,
            teamId,
            expectedRevision: 1,
            requestId: "second-rework",
            changes: { nodeStates: { worker: { ...node, attempt: 3, reworkCount: 2 } } },
          });
        }),
      );
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          const restored = yield* store.readRunDetail({ threadId, teamId });
          assert.isNotNull(restored);
          const restoredNode = restored?.nodeStates["worker"];
          assert.isDefined(restoredNode);
          assert.equal(restoredNode?.reworkCount, 2);
          assert.isFalse(TeamGateRunner.canRework(restoredNode!.reworkCount, 2));
          assert.isTrue(TeamGateRunner.canRework(restoredNode!.reworkCount, 3));
        }),
      );
    }).pipe(Effect.provide(baseLayer)),
  );
});
