import {
  AuthTerminalReadScope,
  WS_METHODS,
  type AuthEnvironmentScope,
  type TeamReadArtifactInput,
  type TeamNodeState,
  type TeamFrame,
  type TeamSnapshot,
  type TeamGetResult,
  type TeamGetInput,
  type TeamSubscribeInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { TeamRuntime } from "./TeamRuntime.ts";

function redactNodes<T extends TeamNodeState | null>(states: Readonly<Record<string, T>>) {
  return Object.fromEntries(
    Object.entries(states).map(([id, state]) => [
      id,
      state?.gate ? { ...state, gate: { ...state.gate, tailPreview: "" } } : state,
    ]),
  );
}
const redactRun = (run: TeamSnapshot): TeamSnapshot => ({
  ...run,
  nodeStates: redactNodes(run.nodeStates),
});
const redactState = (state: TeamGetResult): TeamGetResult =>
  state.activeRun ? { ...state, activeRun: redactRun(state.activeRun) } : state;
function redactFrame(frame: TeamFrame): TeamFrame {
  if (frame.type === "index") return frame;
  if (frame.type !== "delta") return { ...frame, state: redactState(frame.state) };
  const { event } = frame;
  if (event.type === "started")
    return { ...frame, event: { ...event, snapshot: redactRun(event.snapshot) } };
  if (event.type !== "changed" || !event.changes.nodeStates) return frame;
  return {
    ...frame,
    event: {
      ...event,
      changes: { ...event.changes, nodeStates: redactNodes(event.changes.nodeStates) },
    },
  };
}

export function make(team: TeamRuntime["Service"], scopes: readonly AuthEnvironmentScope[]) {
  const terminalRead = scopes.includes(AuthTerminalReadScope);
  return {
    [WS_METHODS.teamStart]: team.start,
    [WS_METHODS.teamRespond]: team.respond,
    [WS_METHODS.teamCommand]: team.command,
    [WS_METHODS.teamGet]: (input: TeamGetInput) =>
      terminalRead ? team.get(input) : Effect.map(team.get(input), redactState),
    [WS_METHODS.teamHistory]: team.history,
    [WS_METHODS.teamSubscribe]: (input: TeamSubscribeInput) =>
      terminalRead ? team.subscribe(input) : Stream.map(team.subscribe(input), redactFrame),
    [WS_METHODS.teamReadArtifact]: (input: TeamReadArtifactInput) =>
      team.readArtifact(input, terminalRead),
  };
}
