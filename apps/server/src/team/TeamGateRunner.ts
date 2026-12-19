import { digestText } from "./TeamIdentity.ts";
import { WorkbenchRpcError, type TeamDagNode, type TeamNodeState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Config from "effect/Config";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { TeamArtifacts } from "./TeamArtifacts.ts";

export type GateCommand = NonNullable<Extract<TeamDagNode, { kind: "gate" }>["command"]>;
export function parseGateScript(script: string | undefined): GateCommand | undefined {
  if (!script || !/^[\w.\-/:@+= ]+$/.test(script)) return;
  const [executable, ...args] = script.trim().split(/ +/);
  if (executable) return { executable, args, cwd: "integration" };
}

type Progress = NonNullable<TeamNodeState["gate"]>;
interface GateRequest {
  readonly teamId: string;
  readonly nodeId: string;
  readonly command: GateCommand;
  readonly cwd: string;
  readonly sourceSha?: string | undefined;
}
export const gateDigest = ({ teamId, nodeId, command, cwd, sourceSha }: GateRequest) =>
  digestText(
    JSON.stringify([
      "gate_command",
      teamId,
      nodeId,
      command.executable,
      command.args,
      command.cwd,
      cwd,
      sourceSha,
    ]),
  );

// At start/accept time a run ID and its private worktree do not exist yet.
// A pre-grant is scoped to this parent checkout, base revision, node and
// exact argv. Only the run created by the accepting request receives it.
export const initialGateDigest = (input: {
  readonly threadId: string;
  readonly parentPath: string;
  readonly baseHeads: readonly string[];
  readonly nodeId: string;
  readonly command: GateCommand;
}) =>
  digestText(
    JSON.stringify([
      "gate_command_initial",
      input.threadId,
      input.parentPath,
      input.baseHeads,
      input.nodeId,
      input.command.executable,
      input.command.args,
      input.command.cwd,
    ]),
  );

export const canRework = (reworkCount: number, maxReworks = 2) => reworkCount < maxReworks;

export const runGate = Effect.fn("TeamGateRunner.runGate")(function* <E, R>(
  input: GateRequest & {
    readonly attempt: number;
    readonly grants: readonly {
      readonly kind: "gate_command" | "publish_checkout";
      readonly digest: string;
    }[];
    readonly artifacts: TeamArtifacts["Service"];
    readonly onProgress: (gate: Progress) => Effect.Effect<unknown, E, R>;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  },
) {
  const { artifacts, teamId, command, cwd } = input;
  const digest = gateDigest(input);
  if (!input.grants.some((grant) => grant.kind === "gate_command" && grant.digest === digest))
    return yield* new WorkbenchRpcError({
      code: "forbidden",
      message: "This gate requires approval for the exact command and checkout.",
    });
  const cap = Math.min(16 * 1024 * 1024, Math.max(1, input.maxOutputBytes ?? 4 * 1024 * 1024));
  const timeout = Math.min(1_800_000, Math.max(1, input.timeoutMs ?? 600_000));
  const ref = { teamId, artifactId: `gate-${digest}-${input.attempt}.log` };
  // Exclusive creation is the durable execution fence. After a crash an ambiguous command requires a new attempt.
  yield* artifacts.write({ ...ref, kind: "gates", text: "" });
  let progress: Progress = { artifactId: ref.artifactId, outputBytes: 0, tailPreview: "" };
  yield* input.onProgress(progress);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = Effect.gen(function* () {
    const systemRoot = yield* Config.String("SystemRoot").pipe(Config.withDefault(""));
    const executablePath = yield* Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin"));
    const child = yield* spawner.spawn(
      ChildProcess.make(command.executable, [...command.args], {
        cwd,
        shell: false,
        extendEnv: false,
        env: {
          PATH: executablePath,
          ...(systemRoot ? { SystemRoot: systemRoot } : {}),
          CI: "1",
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        },
        stdin: "ignore",
        forceKillAfter: "2 seconds",
      }),
    );
    const chunks = Stream.merge(
      child.stdout.pipe(Stream.decodeText()),
      child.stderr.pipe(Stream.decodeText()),
    );
    yield* Stream.runForEach(chunks, (text) =>
      Effect.gen(function* () {
        const remaining = cap - progress.outputBytes;
        const data = new Uint8Array(Math.min(remaining, text.length * 3));
        const { read, written } = new TextEncoder().encodeInto(text, data);
        const chunk = new TextDecoder().decode(data.subarray(0, written));
        if (written > 0) {
          const outputBytes = yield* artifacts.append({ ...ref, text: chunk });
          progress = {
            artifactId: ref.artifactId,
            outputBytes,
            tailPreview: (progress.tailPreview + chunk).slice(-2048),
          };
          yield* input.onProgress(progress);
        }
        if (read < text.length)
          return yield* new WorkbenchRpcError({
            code: "invalid_state",
            message: "Gate exceeded its output limit.",
          });
      }),
    );
    return yield* child.exitCode;
  });
  const exitCode = yield* run.pipe(Effect.scoped, Effect.timeout(timeout));
  const result = { ...progress, exitCode: Number(exitCode) };
  yield* input.onProgress(result);
  return result;
});
