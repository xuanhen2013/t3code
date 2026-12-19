import { useAtomValue } from "@effect/atom-react";
import {
  squashAtomCommandFailure,
  atomCommandFailureMessage,
} from "@t3tools/client-runtime/state/runtime";
import {
  WorkbenchRpcError,
  type ScopedThreadRef,
  type WorkbenchPatchSpecInput,
  type WorkbenchResolveActionInput,
  type WorkbenchStartWaveInput,
  type WorkbenchControlInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";
import { useState } from "react";
import { newMessageId } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const api = serverEnvironment.workbench;
const isWorkbenchError = Schema.is(WorkbenchRpcError);
type Body<T> = Omit<T, "threadId" | "requestId">;
type Change =
  | { patch: WorkbenchPatchSpecInput["patch"] }
  | { resolve: Body<WorkbenchResolveActionInput> }
  | { start: Body<WorkbenchStartWaveInput> }
  | { control: Body<WorkbenchControlInput> };

export function useWorkbench({ environmentId, threadId }: ScopedThreadRef) {
  const m = useMessages();
  const snapshot = useAtomValue(api.threadAtom({ environmentId, threadId }));
  const canEdit = useAtomValue(api.patchSpec.permissionAtom(environmentId));
  const canStart = useAtomValue(api.startWave.permissionAtom(environmentId));
  const canResolve = useAtomValue(api.resolveAction.permissionAtom(environmentId));
  const canControl = useAtomValue(api.control.permissionAtom(environmentId));
  const patch = useAtomCommand(api.patchSpec, { reportFailure: false });
  const resolve = useAtomCommand(api.resolveAction, { reportFailure: false });
  const start = useAtomCommand(api.startWave, { reportFailure: false });
  const control = useAtomCommand(api.control, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (action: Change) => {
    setPending(true);
    setError(null);
    const common = { threadId, requestId: newMessageId() };
    const result = await ("patch" in action
      ? patch({ environmentId, input: { ...common, patch: action.patch } })
      : "resolve" in action
        ? resolve({ environmentId, input: { ...common, ...action.resolve } })
        : "control" in action
          ? control({ environmentId, input: { ...common, ...action.control } })
          : start({ environmentId, input: { ...common, ...action.start } }));
    setPending(false);
    if (result._tag === "Success") return { ok: true as const, value: result.value };
    const cause = squashAtomCommandFailure(result);
    const message = atomCommandFailureMessage(result, m);
    setError(message);
    return {
      ok: false as const,
      message,
      conflict: isWorkbenchError(cause) && cause.code === "revision_conflict" ? cause : undefined,
    };
  };
  return {
    snapshot,
    canEdit,
    canStart,
    canResolve,
    canControl,
    pending,
    error,
    change,
    clearError: () => setError(null),
  };
}
