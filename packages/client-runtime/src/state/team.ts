import {
  type EnvironmentId,
  type ScopedThreadRef,
  type ServerConfig,
  type TeamThreadState,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import { readTeamHistory, subscribe } from "../rpc/client.ts";
import { foldTeamFrame, type TeamProjection } from "../team.ts";
import { createEnvironmentRpcCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

export { foldTeamFrame } from "../team.ts";

function subscribeTeamThread({ threadId }: { readonly threadId: ThreadId }) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const recover = yield* Queue.unbounded<void>();
      let current: TeamProjection | null = null;
      let recovering = false;
      return subscribe(
        WS_METHODS.teamSubscribe,
        { threadId },
        {
          resubscribe: Stream.fromQueue(recover),
        },
      ).pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (frame) {
            if (frame.type === "index" || (recovering && frame.type === "delta")) return null;
            const next = foldTeamFrame(current, frame);
            if (next === null) {
              recovering = true;
              yield* Queue.offer(recover, undefined);
              return null;
            }
            recovering = false;
            if (next === current) return null;
            current = next;
            return next.state;
          }),
        ),
        Stream.filter((value): value is TeamThreadState => value !== null),
      );
    }),
  );
}

export function createTeamAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  config: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const anchors = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "team:index",
    idleTtlMs: 0,
    subscribe: (_input: Record<string, never>) =>
      subscribe(WS_METHODS.teamSubscribe, {}).pipe(
        Stream.filter((frame) => frame.type === "index"),
        Stream.map(
          (frame) => new Map(frame.anchors.map((anchor) => [anchor.parentThreadId, anchor])),
        ),
      ),
  });
  const indexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (get(config(environmentId))?.teamProtocolVersion === undefined) return null;
      const index = get(anchors({ environmentId, input: {} }));
      return index._tag === "Initial" ? undefined : AsyncResult.getOrElse(index, () => null);
    }),
  );
  const live = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "team:thread",
    idleTtlMs: 0,
    subscribe: subscribeTeamThread,
  });
  const anchor = Atom.family((key: string | null) =>
    Atom.make((get) => {
      const ref = key === null ? null : parseScopedThreadKey(key);
      return ref ? (get(indexAtom(ref.environmentId))?.get(ref.threadId) ?? null) : null;
    }),
  );
  const thread = Atom.family((key: string | null) =>
    Atom.make((get) => {
      const ref = key === null ? null : parseScopedThreadKey(key);
      if (!ref) return null;
      const index = get(indexAtom(ref.environmentId));
      if (index === undefined) return undefined;
      if (!index?.has(ref.threadId)) return null;
      return get(live({ environmentId: ref.environmentId, input: { threadId: ref.threadId } }));
    }),
  );
  return {
    indexAtom,
    anchorAtom: (ref: ScopedThreadRef | null) => anchor(ref && scopedThreadKey(ref)),
    threadAtom: (ref: ScopedThreadRef | null) => thread(ref && scopedThreadKey(ref)),
    start: createEnvironmentRpcCommand(runtime, { label: "team:start", tag: WS_METHODS.teamStart }),
    respond: createEnvironmentRpcCommand(runtime, {
      label: "team:respond",
      tag: WS_METHODS.teamRespond,
    }),
    command: createEnvironmentRpcCommand(runtime, {
      label: "team:command",
      tag: WS_METHODS.teamCommand,
    }),
    get: createEnvironmentRpcCommand(runtime, { label: "team:get", tag: WS_METHODS.teamGet }),
    history: createEnvironmentRpcCommand(runtime, {
      label: "team:history",
      tag: WS_METHODS.teamHistory,
      execute: readTeamHistory,
    }),
    readArtifact: createEnvironmentRpcCommand(runtime, {
      label: "team:read-artifact",
      tag: WS_METHODS.teamReadArtifact,
    }),
  };
}
