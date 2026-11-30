import * as NodeUtil from "node:util";
import type { PtyAdapter } from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { ANTIGRAVITY_AUTH_BROWSER_MARKER } from "./antigravityAuthSupport.ts";

const COLUMNS = 120;
const ROWS = 30;
const deviceReplies = new Map([
  ["\x1b[>c", "\x1b[>0;276;0c"],
  ["\x1b[c", "\x1b[?1;2c"],
  ["\x1b[0c", "\x1b[?1;2c"],
  ["\x1b[6n", "\x1b[1;1R"],
]);
const deviceQueries = new RegExp("\x1b\\[(?:>c|0?c|6n)", "g");
const partialDeviceQuery = new RegExp("\x1b(?:\\[[>06]?)?$");
const posixSettings = JSON.stringify({
  statusLine: {
    type: "command",
    command: 'exec "$T3CODE_AGY_QUOTA_NODE" "$T3CODE_AGY_QUOTA_SCRIPT"',
  },
});
const windowsSettings = JSON.stringify({
  statusLine: {
    type: "command",
    command:
      'if defined T3CODE_AGY_QUOTA_NODE "%T3CODE_AGY_QUOTA_NODE%" "%T3CODE_AGY_QUOTA_SCRIPT%"',
  },
});

// The status-line payload also contains account, workspace, and conversation data.
const statusLineScript = `
const fs = require("node:fs");
const path = require("node:path");
try {
  const { quota } = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!quota || typeof quota !== "object" || !Object.values(quota).some((window) =>
    window && !window.disabled && typeof window.remaining_fraction === "number" &&
    window.remaining_fraction >= 0 && window.remaining_fraction <= 1
  )) process.exit(0);
  const target = path.join(process.env.T3CODE_AGY_QUOTA_DIR, "quota.json");
  if (fs.existsSync(target)) process.exit(0);
  const temporary = target + "." + process.pid;
  fs.writeFileSync(temporary, JSON.stringify(quota), { mode: 0o600 });
  fs.renameSync(temporary, target);
} catch {
  process.exitCode = 1;
}
`;

class AntigravityQuotaTerminalExited extends Schema.TaggedError<AntigravityQuotaTerminalExited>()(
  "AntigravityQuotaTerminalExited",
  {},
) {}

export const readAntigravityQuotaTerminal = Effect.fn("readAntigravityQuotaTerminal")(
  function* (input: {
    readonly terminal: PtyAdapter["Service"];
    readonly command: string;
    readonly env: NodeJS.ProcessEnv;
    readonly profileDirectory: string;
    readonly runtimeTempDirectory: string;
    readonly runtimeExecutablePath: string;
    readonly platform: NodeJS.Platform;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scriptPath = path.join(input.runtimeTempDirectory, "quota-statusline.cjs");
    yield* fs.writeFileString(scriptPath, statusLineScript, { mode: 0o600 });
    const exited = Deferred.makeUnsafe<null, AntigravityQuotaTerminalExited>();
    let closed = false;
    const process = yield* Effect.acquireRelease(
      input.terminal.spawn({
        shell: input.command,
        args: [
          "--gemini_dir",
          input.profileDirectory,
          "--app_data_dir",
          "antigravity-acp",
          "--settings",
          input.platform === "win32" ? windowsSettings : posixSettings,
          "--log-file",
          path.join(input.runtimeTempDirectory, "agy.log"),
        ],
        cwd: input.profileDirectory,
        cols: COLUMNS,
        rows: ROWS,
        env: {
          ...input.env,
          TERM: "xterm-256color",
          T3CODE_AGY_QUOTA_DIR: input.runtimeTempDirectory,
          T3CODE_AGY_QUOTA_NODE: input.runtimeExecutablePath,
          T3CODE_AGY_QUOTA_SCRIPT: scriptPath,
        },
      }),
      (process) =>
        Effect.sync(() => {
          if (!closed) process.kill("SIGKILL");
        }).pipe(Effect.ignoreCause),
    );
    let output = "";
    let pendingQuery = "";
    const removeData = process.onData((data) => {
      // No terminal renderer is attached to answer agy's startup queries.
      const terminalData = pendingQuery + data;
      pendingQuery = partialDeviceQuery.exec(terminalData)?.[0] ?? "";
      for (const [query] of terminalData.matchAll(deviceQueries)) {
        const reply = deviceReplies.get(query);
        if (reply === undefined) continue;
        try {
          process.write(reply);
        } catch {
          Deferred.doneUnsafe(exited, Effect.fail(new AntigravityQuotaTerminalExited()));
          return;
        }
      }
      output = NodeUtil.stripVTControlCharacters((output + data).slice(-8192));
      if (
        output.includes(ANTIGRAVITY_AUTH_BROWSER_MARKER) ||
        /(?:sign|log) in with google|sign in to antigravity/i.test(output)
      ) {
        Deferred.doneUnsafe(exited, Effect.succeed(null));
      }
    });
    const removeExit = process.onExit(() => {
      closed = true;
      Deferred.doneUnsafe(exited, Effect.fail(new AntigravityQuotaTerminalExited()));
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        removeData();
        removeExit();
      }),
    );

    // agy fetches quota during startup. The first status-line payloads can be empty.
    const snapshot = fs
      .readFileString(path.join(input.runtimeTempDirectory, "quota.json"))
      .pipe(
        Effect.option,
        Effect.repeat({ schedule: Schedule.spaced("100 millis"), while: Option.isNone }),
        Effect.map(Option.getOrThrow),
      );
    return yield* Effect.raceFirst(snapshot, Deferred.await(exited));
  },
);
