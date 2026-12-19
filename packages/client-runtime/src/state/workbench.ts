import {
  type EnvironmentId,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
  type WorkbenchFrame,
  type WorkbenchGetResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import { subscribe } from "../rpc/client.ts";
import { foldWorkbenchFrame, foldWorkbenchIndex, type WorkbenchIndex } from "../workbench.ts";
import { createEnvironmentRpcCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

function project<A>(
  input: { readonly threadId?: ThreadId },
  fold: (value: A | null, frame: WorkbenchFrame) => A | null,
) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const reset = yield* Queue.unbounded<void>();
      let state: A | null = null;
      let recovering = false;
      return subscribe(WS_METHODS.workbenchSubscribe, input, {
        resubscribe: Stream.fromQueue(reset),
      }).pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (frame) {
            const snapshot = frame.type === "snapshot" || frame.type === "index";
            if (recovering && !snapshot) return null;
            const next = fold(state, frame);
            if (!next) {
              recovering = true;
              yield* Queue.offer(reset, undefined);
              return null;
            }
            // A late snapshot may precede the last good frame. Keep that state,
            // but let the next delta detect a remaining gap and request a fresh snapshot.
            recovering = false;
            if (next === state) return null;
            state = next;
            return next;
          }),
        ),
        Stream.filter((value) => value !== null),
      );
    }),
  );
}
export function createWorkbenchAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  config: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const read = createEnvironmentRpcCommand(runtime, {
    label: "workbench:get",
    tag: WS_METHODS.workbenchGet,
  });
  const index = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "workbench:index",
    idleTtlMs: 0,
    subscribe: (_input: Record<string, never>) => project<WorkbenchIndex>({}, foldWorkbenchIndex),
  });
  const detail = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "workbench:thread",
    idleTtlMs: 0,
    subscribe: ({ threadId }: { threadId: ThreadId }) =>
      project<WorkbenchGetResult>({ threadId }, (state, frame) =>
        foldWorkbenchFrame(state, frame, threadId),
      ),
  });
  const available = Atom.family((id: EnvironmentId) =>
    Atom.make(
      (get) => get(config(id))?.workbenchProtocolVersion === 1 && get(read.permissionAtom(id)),
    ),
  );
  const indexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(available(environmentId))) return null;
      const result = get(index({ environmentId, input: {} }));
      return result._tag === "Success" ? result.value.entries : null;
    }),
  );
  const thread = Atom.family((key: string | null) =>
    Atom.make((get) => {
      const ref = key === null ? null : parseScopedThreadKey(key);
      if (!ref || !get(indexAtom(ref.environmentId))?.has(ref.threadId)) return null;
      const result = get(
        detail({ environmentId: ref.environmentId, input: { threadId: ref.threadId } }),
      );
      return AsyncResult.isSuccess(result) ? result.value : null;
    }),
  );
  return {
    availableAtom: available,
    indexAtom,
    threadAtom: (ref: ScopedThreadRef | null) => thread(ref && scopedThreadKey(ref)),
    get: read,
    patchSpec: createEnvironmentRpcCommand(runtime, {
      label: "workbench:patch",
      tag: WS_METHODS.workbenchPatchSpec,
    }),
    startWave: createEnvironmentRpcCommand(runtime, {
      label: "workbench:start",
      tag: WS_METHODS.workbenchStartWave,
    }),
    control: createEnvironmentRpcCommand(runtime, {
      label: "workbench:control",
      tag: WS_METHODS.workbenchControl,
    }),
    resolveAction: createEnvironmentRpcCommand(runtime, {
      label: "workbench:resolve",
      tag: WS_METHODS.workbenchResolveAction,
    }),
    readArtifact: createEnvironmentRpcCommand(runtime, {
      label: "workbench:artifact",
      tag: WS_METHODS.workbenchReadArtifact,
    }),
  };
}
