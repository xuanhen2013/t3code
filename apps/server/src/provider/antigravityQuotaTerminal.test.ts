import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type {
  PtyAdapter,
  PtyExitEvent,
  PtyProcess,
  PtySpawnInput,
} from "@t3tools/shared/PtyAdapter";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { ANTIGRAVITY_AUTH_BROWSER_MARKER } from "./antigravityAuthSupport.ts";
import { readAntigravityQuotaTerminal } from "./antigravityQuotaTerminal.ts";

class FakeQuotaPty implements PtyProcess {
  readonly pid = 42;
  readonly writes: Array<string | Buffer> = [];
  readonly resizes: Array<[number, number]> = [];
  readonly kills: Array<string | undefined> = [];
  readonly dataListeners = new Set<(data: string) => void>();
  readonly exitListeners = new Set<(event: PtyExitEvent) => void>();
  readonly ready = Deferred.makeUnsafe<void>();

  write(data: string | Buffer) {
    this.writes.push(data);
  }

  resize(cols: number, rows: number) {
    this.resizes.push([cols, rows]);
  }

  kill(signal?: string) {
    this.kills.push(signal);
  }

  onData(callback: (data: string) => void) {
    this.dataListeners.add(callback);
    return () => this.dataListeners.delete(callback);
  }

  onExit(callback: (event: PtyExitEvent) => void) {
    this.exitListeners.add(callback);
    return () => this.exitListeners.delete(callback);
  }

  emitData(data: string) {
    for (const callback of this.dataListeners) callback(data);
  }
}

const makeFixture = Effect.fn("AntigravityQuotaTerminalTest.makeFixture")(function* (
  platform: NodeJS.Platform = "linux",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-profile-" });
  const runtimeTempDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-runtime-" });
  const process = new FakeQuotaPty();
  const spawns: PtySpawnInput[] = [];
  const terminal: PtyAdapter["Service"] = {
    spawn: (input) =>
      Effect.sync(() => {
        spawns.push(input);
        return process;
      }),
  };
  const input = {
    terminal,
    command: `/fixture/${platform}/agy`,
    env: { PATH: `/fixture/${platform}/bin`, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    profileDirectory,
    runtimeTempDirectory,
    runtimeExecutablePath: `/fixture/${platform}/node`,
    platform,
  };
  const terminalFs = FileSystem.FileSystem.of({
    ...fs,
    readFileString: (...args) => {
      if (args[0] === path.join(runtimeTempDirectory, "quota.json")) {
        Deferred.doneUnsafe(process.ready, Effect.void);
      }
      return fs.readFileString(...args);
    },
  });
  const readQuota = readAntigravityQuotaTerminal(input).pipe(
    Effect.provideService(FileSystem.FileSystem, terminalFs),
  );
  return { fs, path, input, process, spawns, readQuota };
});

function assertCleanedUp(process: FakeQuotaPty) {
  assert.deepEqual(process.kills, ["SIGKILL"]);
  assert.equal(process.dataListeners.size, 0);
  assert.equal(process.exitListeners.size, 0);
}

it.layer(NodeServices.layer)("Antigravity quota terminal", (it) => {
  it.effect("keeps startup captures isolated and answers split terminal queries", () =>
    Effect.gen(function* () {
      const first = yield* makeFixture("linux");
      const second = yield* makeFixture("win32");
      const firstFiber = yield* Effect.scoped(first.readQuota).pipe(Effect.forkChild);
      const secondFiber = yield* Effect.scoped(second.readQuota).pipe(Effect.forkChild);
      yield* Deferred.await(first.process.ready);
      yield* Deferred.await(second.process.ready);
      assert.isUndefined(firstFiber.pollUnsafe());
      assert.isUndefined(secondFiber.pollUnsafe());

      for (const fixture of [first, second]) {
        assert.lengthOf(fixture.spawns, 1);
        const spawn = fixture.spawns[0]!;
        assert.equal(spawn.shell, fixture.input.command);
        assert.equal(spawn.cwd, fixture.input.profileDirectory);
        assert.equal(spawn.cols, 120);
        assert.equal(spawn.rows, 30);
        const statusLineCommand =
          fixture.input.platform === "win32"
            ? 'if defined T3CODE_AGY_QUOTA_NODE "%T3CODE_AGY_QUOTA_NODE%" "%T3CODE_AGY_QUOTA_SCRIPT%"'
            : 'exec "$T3CODE_AGY_QUOTA_NODE" "$T3CODE_AGY_QUOTA_SCRIPT"';
        assert.deepEqual(spawn.args, [
          "--gemini_dir",
          fixture.input.profileDirectory,
          "--app_data_dir",
          "antigravity-acp",
          "--settings",
          JSON.stringify({ statusLine: { type: "command", command: statusLineCommand } }),
          "--log-file",
          fixture.path.join(fixture.input.runtimeTempDirectory, "agy.log"),
        ]);
        assert.deepEqual(spawn.env, {
          ...fixture.input.env,
          TERM: "xterm-256color",
          T3CODE_AGY_QUOTA_DIR: fixture.input.runtimeTempDirectory,
          T3CODE_AGY_QUOTA_NODE: fixture.input.runtimeExecutablePath,
          T3CODE_AGY_QUOTA_SCRIPT: fixture.path.join(
            fixture.input.runtimeTempDirectory,
            "quota-statusline.cjs",
          ),
        });
      }
      assert.notEqual(
        first.spawns[0]?.env.T3CODE_AGY_QUOTA_DIR,
        second.spawns[0]?.env.T3CODE_AGY_QUOTA_DIR,
      );
      const firstRefreshed = JSON.stringify({ "gemini-5h": { remaining_fraction: 0.8 } });
      const secondRefreshed = JSON.stringify({ "3p-weekly": { remaining_fraction: 0.6 } });
      first.process.emitData("\u001b[");
      assert.deepEqual(first.process.writes, []);
      first.process.emitData("c\u001b[>");
      first.process.emitData("c\u001b[0");
      first.process.emitData("c\u001b[6");
      first.process.emitData("n");
      assert.deepEqual(first.process.writes, [
        "\u001b[?1;2c",
        "\u001b[>0;276;0c",
        "\u001b[?1;2c",
        "\u001b[1;1R",
      ]);
      assert.deepEqual(second.process.writes, []);
      yield* first.fs.writeFileString(
        first.path.join(first.input.runtimeTempDirectory, "quota.json"),
        firstRefreshed,
      );
      yield* TestClock.adjust("100 millis");
      assert.equal(yield* Fiber.join(firstFiber), firstRefreshed);
      assert.isUndefined(secondFiber.pollUnsafe());
      yield* second.fs.writeFileString(
        second.path.join(second.input.runtimeTempDirectory, "quota.json"),
        secondRefreshed,
      );
      yield* TestClock.adjust("100 millis");

      assert.equal(yield* Fiber.join(secondFiber), secondRefreshed);
      for (const fixture of [first, second]) {
        assert.deepEqual(fixture.process.resizes, []);
        assertCleanedUp(fixture.process);
      }
    }),
  );

  it.effect("returns sign-in required when startup reports authentication", () =>
    Effect.gen(function* () {
      for (const message of [["Sign in ", "with Google"], [ANTIGRAVITY_AUTH_BROWSER_MARKER]]) {
        const fixture = yield* makeFixture();
        const fiber = yield* Effect.scoped(fixture.readQuota).pipe(Effect.forkChild);
        yield* Deferred.await(fixture.process.ready);
        for (const chunk of message) fixture.process.emitData(chunk);
        assert.isNull(yield* Fiber.join(fiber));
        assert.deepEqual(fixture.process.writes, []);
        assertCleanedUp(fixture.process);
      }
    }),
  );

  it.effect("cleans up the owned terminal on timeout and interruption", () =>
    Effect.gen(function* () {
      for (const outcome of ["timeout", "interruption"] as const) {
        const fixture = yield* makeFixture();
        const fiber = yield* Effect.scoped(
          fixture.readQuota.pipe(Effect.timeout("20 seconds"), Effect.result),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(fixture.process.ready);
        if (outcome === "timeout") {
          yield* TestClock.adjust("20 seconds");
          const result = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(result) && Cause.isTimeoutError(result.failure));
        } else {
          yield* Fiber.interrupt(fiber);
          const exit = fiber.pollUnsafe();
          assert.isTrue(
            exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
          );
        }
        assert.deepEqual(fixture.process.writes, []);
        assertCleanedUp(fixture.process);
      }
    }),
  );
});

it.live("captures the first usable startup quota without the rest of the payload", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture();
    const fiber = yield* Effect.scoped(fixture.readQuota).pipe(Effect.forkChild);
    yield* Deferred.await(fixture.process.ready);
    const script = fixture.path.join(fixture.input.runtimeTempDirectory, "quota-statusline.cjs");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const capture = (payload: unknown) =>
      spawner.exitCode(
        ChildProcess.make(process.execPath, [script], {
          stdin: Stream.encodeText(Stream.make(JSON.stringify(payload))),
          env: { T3CODE_AGY_QUOTA_DIR: fixture.input.runtimeTempDirectory },
          extendEnv: true,
        }),
      );
    const quotaFile = fixture.path.join(fixture.input.runtimeTempDirectory, "quota.json");
    assert.equal(Number(yield* capture({ quota: {} })), 0);
    assert.equal(
      Number(
        yield* capture({
          quota: {
            invalid: { remaining_fraction: 2 },
            disabled: { remaining_fraction: 0.5, disabled: true },
          },
        }),
      ),
      0,
    );
    assert.isFalse(yield* fixture.fs.exists(quotaFile));
    assert.isUndefined(fiber.pollUnsafe());
    const quota = { "gemini-5h": { remaining_fraction: 0.7 } };
    assert.equal(Number(yield* capture({ quota, account: "private", workspace: "private" })), 0);
    assert.equal(Number(yield* capture({ quota: { later: { remaining_fraction: 0.5 } } })), 0);
    assert.deepEqual((yield* fixture.fs.readDirectory(fixture.input.runtimeTempDirectory)).sort(), [
      "quota-statusline.cjs",
      "quota.json",
    ]);
    assert.equal(yield* Fiber.join(fiber), JSON.stringify(quota));
    assert.deepEqual(fixture.process.writes, []);
    assertCleanedUp(fixture.process);
  }).pipe(Effect.provide(NodeServices.layer)),
);
