import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { ShieldQuestionIcon, UsersIcon } from "lucide-react";
import { lazy, Suspense } from "react";
import { serverEnvironment } from "../../state/server";
import { cn } from "../../lib/utils";
import { useThreadNowDisclosure } from "../chat/ThreadNow";
import { InlineButton } from "../ui/button";
import { currentPhase, type TeamControls } from "./teamControls";
import { Elapsed, ModelChip, OpenStudio } from "./teamPresentation";
import { TeamRunMenu } from "./TeamRunMenu";
const TeamTriageBanner = lazy(() => import("./studio/TeamTriageBanner"));
export default function TeamPill({
  controls,
  attention,
  count = 0,
}: {
  controls: TeamControls;
  attention?: string;
  count?: number;
}) {
  const { run, environmentId } = controls;
  const gt = useGT();
  const { open, setOpen, panelId } = useThreadNowDisclosure();
  const providers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.providers,
  );
  const states = Object.values(run.nodeStates);
  const active = states.filter((s) => s.status === "running").length;
  const models = Array.from(
    new Map(
      states.flatMap(({ resolvedModel: model }) =>
        model ? [[model.instanceId, model] as const] : [],
      ),
    ).values(),
  ).slice(0, 3);
  const index = currentPhase(run);
  const { phases } = run.dag;
  const total = phases.length;
  const phase = total
    ? gt`Phase ${{ current: Math.min(index + 1, total) }}/${{ total }}`
    : gt`Planning`;
  const status = run.status.startsWith("paused")
    ? gt`Paused`
    : run.status === "merging"
      ? gt`Merging`
      : run.status === "verifying"
        ? gt`Verifying`
        : gt`${{ active }} active`;
  return (
    <div className="@container space-y-2 text-xs">
      <div
        className={cn(
          "flex h-9 items-center gap-2 rounded-full border pe-1.5 ps-3 shadow-xs",
          attention ? "border-warning/35 bg-warning/5" : "bg-card",
        )}
      >
        {attention ? (
          <>
            <ShieldQuestionIcon className="size-4 shrink-0 text-warning-foreground" />
            <span className="min-w-0 truncate font-medium text-warning-foreground">
              {attention}
            </span>
            {count > 1 && (
              <span className="hidden shrink-0 text-muted-foreground @[480px]:inline">{gt`+${{ more: count - 1 }} more awaiting action`}</span>
            )}
            <InlineButton
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => setOpen(!open)}
            >
              {open ? gt`Hide` : gt`Review`}
            </InlineButton>
          </>
        ) : (
          <>
            {models.length ? (
              <span className="hidden shrink-0 -space-x-1 @[365px]:flex">
                {models.map((selection) => (
                  <span
                    key={selection.instanceId}
                    className="inline-grid size-5 place-items-center rounded-full bg-card ring-1 ring-border"
                  >
                    <ModelChip providers={providers ?? []} selection={selection} iconOnly />
                  </span>
                ))}
              </span>
            ) : (
              <UsersIcon className="size-3.5 shrink-0 text-info-foreground" />
            )}
            {total > 0 && (
              <span className="hidden w-14 shrink-0 gap-0.5 @[480px]:flex">
                {phases.map((p, i) => (
                  <span
                    key={p.id}
                    className={cn(
                      "h-1 flex-1 rounded-full",
                      i < index ? "bg-success" : i === index ? "bg-info" : "bg-muted",
                    )}
                  />
                ))}
              </span>
            )}
            <span className="truncate font-medium tabular-nums">
              {phase} · V{run.reqVersion} · {status}
            </span>
            <span className="hidden shrink-0 text-muted-foreground @[405px]:inline">
              <Elapsed start={run.createdAt} end={run.completedAt} />
            </span>
          </>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-1">
          <OpenStudio run={run} environmentId={environmentId} attention={!!attention} />
          <TeamRunMenu {...controls} />
        </span>
      </div>
      {attention && open && (
        <div id={panelId} className="max-h-[50dvh] overflow-y-auto overscroll-contain">
          <Suspense fallback={gt`Loading…`}>
            <TeamTriageBanner {...controls} />
          </Suspense>
        </div>
      )}
    </div>
  );
}
