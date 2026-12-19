import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope } from "@t3tools/contracts";
import type {
  ModelSelection,
  ProjectId,
  ScopedThreadRef,
  WorkbenchGetResult,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { arenaModels } from "@t3tools/shared/workbench";
import { msg, useGT, type M } from "gt-react";
import { CornerDownLeftIcon, PlusIcon, TrophyIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { newMessageId } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import type { ThreadNowItem } from "../chat/ThreadNow";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { ModelChoice } from "./ModelChoice";
import { readyModels } from "./modelPool";

export interface ArenaLaunch {
  intent: string;
  blockId?: string;
  participants: readonly ModelSelection[];
  includeDirty: boolean;
}
interface Props {
  target: ComposerThreadTarget;
  thread: ScopedThreadRef | null;
  current: ModelSelection | undefined;
  projectId: ProjectId | null;
  dirty: boolean | undefined;
  snapshot: WorkbenchGetResult | null | undefined;
  start: (launch: ArenaLaunch) => Promise<boolean>;
}
const focusLauncher = (element: HTMLElement | null) => element?.focus({ preventScroll: true });
const same = (a: ModelSelection | undefined, b: ModelSelection) =>
  a?.instanceId === b.instanceId && a.model === b.model;
function Controls({
  thread,
  projectId,
  current,
  dirty,
  proposed,
  intent,
  submit,
}: Pick<Props, "projectId" | "dirty"> & {
  thread: ScopedThreadRef;
  current: ModelSelection;
  proposed: readonly ModelSelection[] | undefined;
  intent: string;
  submit: (request: ArenaLaunch | null) => Promise<void>;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const pool = config ? readyModels(config, projectId) : [];
  const canInclude =
    useEnvironmentScope(thread.environmentId, AuthFilesystemReadScope) && dirty === true;
  const defaults =
    proposed ??
    (config && projectId
      ? arenaModels(
          pool,
          current,
          resolveProjectSettings(config.settings, projectId).settings.workbenchPreferences,
        )
      : [current]);
  const [choices, setChoices] = useState<readonly (ModelSelection | null)[]>(
    proposed ?? [null, null],
  );
  const [task, setTask] = useState(intent);
  const [includeDirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const selected = choices.map((choice, i) => {
    if (choice || defaults[i] || i < 2) return choice ?? defaults[i];
    return pool.find(
      ({ selection }) =>
        !same(choices[0] ?? defaults[0], selection) && !same(choices[1] ?? defaults[1], selection),
    )?.selection;
  });
  const participants = selected.filter((m): m is ModelSelection => !!m);
  const extra = pool.find((p) => !participants.some((m) => same(m, p.selection)));
  const valid =
    task.trim() &&
    participants.length === choices.length &&
    participants.every(
      (model, i) =>
        pool.some((p) => same(model, p.selection)) &&
        !participants.slice(0, i).some((m) => same(m, model)),
    );
  const start = () => {
    if (!valid || busy) return;
    setBusy(true);
    void submit({
      intent: task.trim(),
      participants,
      includeDirty: canInclude && includeDirty,
    }).finally(() => setBusy(false));
  };
  const third = choices.length === 3;
  const addLabel = third ? gt`Remove third model` : gt`Add third model`;
  return (
    <span className="flex w-full min-w-0 items-center gap-1 text-xs">
      <span className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-x-contain">
        {intent ? (
          <SharedTooltipTrigger
            label={intent}
            render={<span className="max-w-36 min-w-14 truncate font-medium" />}
          >
            {intent}
          </SharedTooltipTrigger>
        ) : (
          <span className="min-w-20 flex-1">
            <Input
              ref={focusLauncher}
              aria-label={gt`Task`}
              placeholder={gt`Task`}
              value={task}
              maxLength={8192}
              onChange={(e) => setTask(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  start();
                }
              }}
            />
          </span>
        )}
        {["execute", "challenge", "third"].slice(0, choices.length).map((slot, index) => (
          <span
            key={slot}
            className="min-w-16 max-w-36 flex-1 truncate rounded-full border bg-background/60"
          >
            <ModelChoice
              compact
              label={gt`Model ${{ number: index + 1 }}`}
              value={selected[index] ?? null}
              pool={pool}
              disabled={!pool.length || busy}
              onChange={(model) => {
                const next = [...choices];
                if (model) {
                  const duplicate = selected.findIndex((m) => same(m, model));
                  if (duplicate >= 0 && duplicate !== index)
                    next[duplicate] = selected[index] ?? null;
                }
                next[index] = model;
                setChoices(next);
              }}
            />
          </span>
        ))}
        <Button
          size="icon-xs-pill"
          variant="ghost-muted"
          aria-label={addLabel}
          title={addLabel}
          disabled={busy || (!third && !extra)}
          onClick={() =>
            setChoices(third ? choices.slice(0, 2) : [...choices, extra?.selection ?? null])
          }
        >
          {third ? <XIcon /> : <PlusIcon />}
        </Button>
        {canInclude && (
          <SharedTooltipTrigger
            label={gt`Include uncommitted changes`}
            render={<label className="inline-flex shrink-0 cursor-pointer items-center gap-1" />}
          >
            <Checkbox
              aria-label={gt`Include uncommitted changes`}
              checked={includeDirty}
              onCheckedChange={setDirty}
              disabled={busy}
            />
            <span>{gt`Include uncommitted changes`}</span>
          </SharedTooltipTrigger>
        )}
      </span>
      <Button
        size="xs"
        disabled={!valid || busy}
        aria-label={gt`Start Arena`}
        title={valid ? task : !task.trim() ? gt`Task` : gt`Choose two or three enabled models.`}
        ref={intent && !proposed ? focusLauncher : undefined}
        onClick={start}
      >
        <span className="hidden @min-[420px]:inline">{gt`Start`}</span>
        <CornerDownLeftIcon />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        disabled={busy}
        aria-label={gt`Cancel`}
        onClick={() => void submit(null)}
      >
        <XIcon />
      </Button>
    </span>
  );
}

export function useArenaBanner({
  target,
  thread,
  projectId,
  snapshot,
  current,
  dirty,
  start,
}: Props): ComposerBannerStackItem | null {
  const gt = useGT();
  const local = useComposerDraftStore((s) => s.getComposerDraft(target)?.waveDraft?.arena);
  const resolve = useAtomCommand(serverEnvironment.workbench.resolveAction, {
    reportFailure: false,
  });
  const action = snapshot?.actions.find(
    (a) =>
      a.kind === "request_capability" && snapshot.waves.some((w) => w.id === a.waveId && w.arena),
  );
  const proposal = snapshot?.waves.find((w) => w.id === action?.waveId);
  if (!thread || !current || (!local && !proposal?.arena)) return null;
  const submit = async (launch: ArenaLaunch | null) => {
    if (local) {
      if (!launch || (await start({ ...local, ...launch }))) {
        for (const key of [target, thread]) {
          const store = useComposerDraftStore.getState();
          if (store.getComposerDraft(key)?.waveDraft?.arena === local)
            store.setWaveDraft(key, null);
        }
      }
    } else if (action) {
      const result = await resolve({
        environmentId: thread.environmentId,
        input: {
          ...action,
          threadId: thread.threadId,
          requestId: newMessageId(),
          decision: launch ? "accept" : "reject",
          ...(launch
            ? { arena: { participants: launch.participants, includeDirty: launch.includeDirty } }
            : {}),
        },
      });
      if (result._tag === "Failure")
        toastManager.add({ type: "error", title: gt`Could not start Arena.` });
    }
  };
  const intent = local?.intent ?? proposal!.intent;
  return {
    id: "arena-launch",
    variant: "info",
    icon: <TrophyIcon />,
    title: gt`Arena`,
    controls: (
      <Controls
        key={JSON.stringify([thread, local ?? action?.actionId])}
        thread={thread}
        projectId={projectId}
        dirty={dirty}
        current={current}
        intent={intent}
        proposed={local ? undefined : proposal?.arena?.participants.map((p) => p.model)}
        submit={submit}
      />
    ),
  };
}

export function arenaProgress(
  snapshot: WorkbenchGetResult,
  open: (id: string) => unknown,
  m: M,
): ThreadNowItem | null {
  const wave = snapshot.waves.findLast(
    (w) =>
      w.arena &&
      (w.status === "running" || w.status === "waiting") &&
      !snapshot.actions.some((a) => a.waveId === w.id && a.kind === "request_capability"),
  );
  if (!wave?.arena) return null;
  const count = wave.arena.participants.filter((p) => p.candidateId).length;
  const ready = snapshot.actions.filter(
    (a) => a.waveId === wave.id && a.kind === "choose_candidate",
  ).length;
  return {
    id: wave.id,
    icon: <TrophyIcon />,
    title: (
      <span className="truncate">
        {m(msg("Arena"))} {count}/{wave.arena.participants.length}
      </span>
    ),
    description: ready
      ? m(msg`Ready to choose · ${{ count: ready }}`)
      : wave.waitReasons.includes("approval")
        ? m(msg("CLI gate"))
        : null,
    actions: <InlineButton onClick={() => open(wave.id)}>{m(msg("Open comparison"))}</InlineButton>,
  };
}
