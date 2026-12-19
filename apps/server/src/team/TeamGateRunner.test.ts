// oxlint-disable effecttsgo/node-builtin-import -- The gate fixture coordinates real child processes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import * as TeamGateRunner from "./TeamGateRunner.ts";

const teamId = "gate-team";
const baseLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-gate-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const layerTest = TeamArtifacts.layer.pipe(Layer.provideMerge(baseLayer));
describe("TeamGateRunner", () => {
  it("accepts only a plain argv gate script and rejects shell expressions", () => {
    assert.deepEqual(TeamGateRunner.parseGateScript("  pnpm  run test -- --quiet  "), {
      executable: "pnpm",
      args: ["run", "test", "--", "--quiet"],
      cwd: "integration",
    });
    for (const script of [
      undefined,
      "",
      "   ",
      "echo ok && touch marker",
      "echo x | cat",
      "echo $(whoami)",
      "echo 'quoted'",
      "echo x; touch marker",
      "echo x\nnext",
    ]) {
      assert.isUndefined(TeamGateRunner.parseGateScript(script));
    }
  });

  it("scopes an initial gate approval to the thread, checkout, revisions, node and exact command", () => {
    const input = {
      threadId: "thread:parent",
      parentPath: "/repo",
      baseHeads: ["base-a", "base-b"],
      nodeId: "test",
      command: { executable: "pnpm", args: ["test"], cwd: "integration" as const },
    };
    const digest = TeamGateRunner.initialGateDigest(input);
    assert.equal(TeamGateRunner.initialGateDigest({ ...input }), digest);
    const altered = [
      { ...input, threadId: "thread:other" },
      { ...input, parentPath: "/other" },
      { ...input, baseHeads: ["base-a", "new-base"] },
      { ...input, nodeId: "other" },
      { ...input, command: { ...input.command, executable: "npm" } },
      { ...input, command: { ...input.command, args: ["test", "--watch"] } },
      { ...input, command: { ...input.command, cwd: "parent" as const } },
    ];
    for (const change of altered) assert.notEqual(TeamGateRunner.initialGateDigest(change), digest);
  });

  it.live("appends output to a readable artifact while the command is still running", () =>
    Effect.gen(function* () {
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
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const artifacts = yield* TeamArtifacts.TeamArtifacts;
      const cwd = NodePath.join(baseDir, "integration");
      NodeFS.mkdirSync(cwd);
      const marker = NodePath.join(cwd, "ran");
      const command = {
        executable: process.execPath,
        args: [
          "-e",
          `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n"); process.stderr.write("failed\\n"); process.exitCode = 7;`,
        ],
        cwd: "integration" as const,
      };
      const nodeId = "failure";
      const sourceSha = "a".repeat(40);
      const digest = TeamGateRunner.gateDigest({ teamId, nodeId, command, cwd, sourceSha });
      const changedSourceDigest = TeamGateRunner.gateDigest({
        teamId,
        nodeId,
        command,
        cwd,
        sourceSha: "b".repeat(40),
      });
      const otherDigest = TeamGateRunner.gateDigest({
        teamId,
        nodeId,
        command,
        cwd: NodePath.join(baseDir, "other"),
        sourceSha,
      });
      assert.notEqual(digest, otherDigest);
      assert.notEqual(digest, changedSourceDigest);
      const run = (grants: ReadonlyArray<{ kind: "gate_command"; digest: string }>) =>
        TeamGateRunner.runGate({
          teamId,
          nodeId,
          attempt: 1,
          command,
          cwd,
          sourceSha,
          grants,
          artifacts,
          onProgress: () => Effect.void,
        });

      yield* run([]).pipe(Effect.flip);
      yield* run([{ kind: "gate_command", digest: otherDigest }]).pipe(Effect.flip);
      yield* run([{ kind: "gate_command", digest: changedSourceDigest }]).pipe(Effect.flip);
      assert.isFalse(NodeFS.existsSync(marker));
      const gate = yield* run([{ kind: "gate_command", digest }]);
      assert.equal(NodeFS.readFileSync(marker, "utf8"), "ran\n");
      assert.equal(gate.exitCode, 7);
      assert.include(gate.tailPreview, "failed\n");
      const artifact = yield* artifacts.read({ teamId, artifactId: gate.artifactId });
      assert.equal(artifact.text, "failed\n");
      assert.equal(gate.outputBytes, Buffer.byteLength(artifact.text));
      yield* run([{ kind: "gate_command", digest }]).pipe(Effect.flip);
      assert.equal(NodeFS.readFileSync(marker, "utf8"), "ran\n");
      assert.equal(
        (yield* artifacts.read({ teamId, artifactId: gate.artifactId })).text,
        "failed\n",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it("enforces the rework cap", () => {
    assert.isTrue(TeamGateRunner.canRework(0, 2));
    assert.isTrue(TeamGateRunner.canRework(1, 2));
    assert.isFalse(TeamGateRunner.canRework(2, 2));
    assert.isFalse(TeamGateRunner.canRework(0, 0));
  });
});
