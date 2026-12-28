import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeUtil from "node:util";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";

import * as ProcessRunner from "../processRunner.ts";
import { runCodexTaskLoopChallenge } from "../textGeneration/CodexTaskLoopChallenge.ts";
import * as TaskLoopEvidence from "./TaskLoopEvidence.ts";

it.live(
  "collects only safe, bounded repository evidence without running scripts or Git filters",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processes = yield* ProcessRunner.ProcessRunner;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "task-loop-evidence-" }),
      );
      const workspace = path.join(root, "workspace");
      const source = path.join(workspace, "src");
      const filterMarker = path.join(root, "filter-fired");
      const scriptMarker = path.join(root, "script-fired");
      yield* fs.makeDirectory(source, { recursive: true });
      yield* fs.writeFileString(path.join(root, "outside.ts"), "OUTSIDE-CONTENT-MUST-NOT-LEAK");
      yield* fs.writeFileString(path.join(source, "safe.ts"), "export const visible = 1;\n");
      yield* fs.symlink(path.join(root, "outside.ts"), path.join(source, "link.ts"));
      yield* fs.writeFileString(path.join(source, "secret.ts"), "SECRET-FILE-MUST-NOT-LEAK");
      yield* fs.writeFileString(path.join(workspace, ".gitattributes"), "*.ts filter=evil\n");
      yield* fs.writeFileString(
        path.join(workspace, "package.json"),
        JSON.stringify({ scripts: { test: `touch ${scriptMarker}` } }),
      );

      const git = (args: ReadonlyArray<string>) =>
        processes
          .run({ command: "git", args, cwd: workspace })
          .pipe(Effect.tap((result) => Effect.sync(() => expect(result.code).toBe(0))));
      yield* git(["init", "-b", "main"]);
      yield* git(["config", "user.email", "task-loop@example.test"]);
      yield* git(["config", "user.name", "Task Loop Test"]);
      yield* git(["add", ".gitattributes", "src/safe.ts"]);
      yield* git(["commit", "-m", "initial"]);
      yield* git(["config", "filter.evil.clean", `sh -c 'echo fired >> "${filterMarker}"; cat'`]);
      yield* git(["config", "filter.evil.required", "true"]);
      yield* fs.writeFileString(path.join(source, "safe.ts"), "export const visible = 2;\n");

      const evidence = yield* TaskLoopEvidence.makeEvidence;
      const result = yield* evidence.collect(
        workspace,
        "Inspect src/safe.ts src/link.ts src/secret.ts and ../outside.ts.",
        [{ name: "project-check" }],
      );
      expect(result.excerpts).toEqual([
        { path: "src/safe.ts", text: "export const visible = 2;\n" },
      ]);
      expect(result.scripts).toEqual(expect.arrayContaining(["test", "project-check"]));
      expect(JSON.stringify(result)).not.toContain("OUTSIDE-CONTENT-MUST-NOT-LEAK");
      expect(JSON.stringify(result)).not.toContain("SECRET-FILE-MUST-NOT-LEAK");
      expect(JSON.stringify(result)).not.toContain(`touch ${scriptMarker}`);
      expect(yield* fs.exists(filterMarker)).toBe(false);
      expect(yield* fs.exists(scriptMarker)).toBe(false);
    }).pipe(
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it.live("recognizes a registered Git worktree and rejects an unrelated directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processes = yield* ProcessRunner.ProcessRunner;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "task-loop-owned-worktree-" }),
    );
    const project = path.join(root, "project");
    const worktree = path.join(root, "linked worktree");
    const unrelated = path.join(root, "unrelated");
    yield* fs.makeDirectory(project);
    yield* fs.makeDirectory(unrelated);
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      processes
        .run({ command: "git", cwd, args })
        .pipe(Effect.tap((result) => Effect.sync(() => expect(result.code).toBe(0))));
    yield* git(project, ["init", "-b", "main"]);
    yield* git(project, [
      "-c",
      "user.name=Task Loop",
      "-c",
      "user.email=task-loop@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    yield* git(project, ["worktree", "add", "-b", "linked", worktree]);
    yield* git(unrelated, ["init", "-b", "main"]);
    const evidence = yield* TaskLoopEvidence.makeEvidence;
    expect(yield* evidence.ownsWorktree(project, project)).toBe(true);
    expect(yield* evidence.ownsWorktree(project, yield* fs.realPath(worktree))).toBe(true);
    expect(yield* evidence.ownsWorktree(project, unrelated)).toBe(false);
  }).pipe(
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Effect.scoped,
  ),
);

it.live("does not log the Codex challenge request even at debug level", () => {
  const logs: string[] = [];
  const logger = Logger.make((entry) => {
    logs.push(
      NodeUtil.inspect(Logger.formatStructured.log(entry), {
        depth: null,
        maxStringLength: null,
        maxArrayLength: null,
      }),
    );
  });
  const marker = "LOCAL-TASK-LOOP-PRIVATE-PROMPT";
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "task-loop-log-codex-" }),
    );
    const binaryPath = yield* Effect.sync(() =>
      writeFakeCli({
        directory: path.join(root, "bin"),
        name: "codex",
        source: [
          'import * as Readline from "node:readline";',
          'const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");',
          "for await (const line of Readline.createInterface({ input: process.stdin })) {",
          "  const frame = JSON.parse(line);",
          '  if (frame.method === "initialize") send({ id: frame.id, result: { userAgent: "test/0.179.0", codexHome: "/tmp/fake", platformFamily: "unix", platformOs: "macos" } });',
          '  else if (frame.method === "thread/start") send({ id: frame.id, result: { isolatedDynamicTools: true, thread: { id: "thread-1", ephemeral: true, environments: [] }, instructionSources: [], model: frame.params.model, approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } } });',
          '  else if (frame.method === "turn/start") {',
          '    send({ id: frame.id, result: { turn: { id: "turn-1" } } });',
          `    const text = JSON.stringify(frame.params).includes(${JSON.stringify(marker)}) ? "prompt-received" : "prompt-missing";`,
          '    send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", text } } });',
          '    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });',
          "  }",
          "}",
        ].join("\n"),
      }),
    );
    yield* Effect.logDebug("TASK-LOOP-DEBUG-LOG-CONTROL");
    const response = yield* runCodexTaskLoopChallenge({
      binaryPath,
      cwd: root,
      environment: { PATH: env.PATH, HOME: root },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      prompt: marker,
      outputSchema: { type: "object" },
    });
    expect(response).toBe("prompt-received");
    const printed = logs.join("\n");
    expect(printed).toContain("TASK-LOOP-DEBUG-LOG-CONTROL");
    expect(printed).not.toContain(marker);
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, "Debug"),
    Effect.withLogger(logger),
    Effect.provide(NodeServices.layer),
  );
});
