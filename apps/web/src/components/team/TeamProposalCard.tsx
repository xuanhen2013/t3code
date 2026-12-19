import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveEffectiveCapabilityProfiles } from "@t3tools/client-runtime/team";
import type { EnvironmentId, TeamProposal } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CheckCircle2Icon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { newMessageId } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { describeRole, ModelChip, OpenStudio, RoleIcon, WorkspaceBadge } from "./teamPresentation";
import { reportTeamFailure } from "./useTeamLifecycle";

export function TeamProposalCard({
  environmentId,
  proposal,
}: {
  environmentId: EnvironmentId;
  proposal: TeamProposal;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, proposal.parentThreadId));
  const canRespond = useAtomValue(serverEnvironment.team.respond.permissionAtom(environmentId));
  const respond = useAtomCommand(serverEnvironment.team.respond, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<Pick<TeamProposal, "status" | "teamId">>({
    status: "pending",
  });
  if (config?.teamProtocolVersion === undefined) return null;
  const status = proposal.status === "pending" ? decision.status : proposal.status;
  const teamId = proposal.teamId ?? decision.teamId;
  if (status !== "pending")
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {status === "accepted" ? (
          <CheckCircle2Icon className="size-3.5 text-success-foreground" />
        ) : (
          <UsersIcon className="size-3.5" />
        )}
        {status === "accepted"
          ? gt`Team started`
          : status === "declined"
            ? gt`Team declined`
            : gt`Proposal cancelled`}
        <span className="h-px flex-1 bg-border" />
        {status === "accepted" && teamId && (
          <OpenStudio
            environmentId={environmentId}
            run={{ parentThreadId: proposal.parentThreadId, teamId }}
          />
        )}
      </div>
    );
  const profiles = resolveEffectiveCapabilityProfiles({
    settings: config.settings,
    providers: config.providers,
    projectId: thread?.projectId ?? null,
    threadModelSelection: thread?.modelSelection ?? null,
  });
  const decide = async (choice: "accept" | "decline") => {
    setBusy(true);
    const result = await respond({
      environmentId,
      input: {
        threadId: proposal.parentThreadId,
        proposalId: proposal.proposalId,
        decision: choice,
        requestId: newMessageId(),
      },
    });
    if (result._tag === "Success") setDecision(result.value);
    else reportTeamFailure(result, m);
    setBusy(false);
  };
  return (
    <section className="@container space-y-3 rounded-xl border border-t-2 border-t-info/60 bg-card p-4 text-sm shadow-xs">
      <div className="flex items-center gap-2 font-medium">
        <UsersIcon className="size-4" />
        {gt`Team proposal`}
        <span className="ms-auto text-xs text-muted-foreground">
          {gt`Estimated phases`} · {proposal.estimatedPhases}
        </span>
      </div>
      <p className="font-medium whitespace-pre-wrap wrap-anywhere">{proposal.goal}</p>
      {proposal.reason ? (
        <p className="text-xs leading-relaxed wrap-anywhere text-muted-foreground">
          {proposal.reason}
        </p>
      ) : null}
      {proposal.suggestedCapabilities.length > 0 && (
        <div className="grid grid-cols-1 gap-2 @[380px]:grid-cols-2">
          {proposal.suggestedCapabilities.map((id) => {
            const profile = profiles[id];
            const role = describeRole(id, profile?.profile.label, m);
            return (
              <div
                key={id}
                className="grid min-w-0 gap-2 rounded-lg border bg-background/60 p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <RoleIcon id={id} />
                  <span className="me-auto truncate font-medium">{role.title}</span>
                  {profile && <WorkspaceBadge isolated={profile.workspace === "isolated"} />}
                </div>
                {profile?.resolvedModel ? (
                  <ModelChip providers={config.providers} selection={profile.resolvedModel} />
                ) : (
                  <span>
                    <Badge variant="warning">{gt`No available model`}</Badge>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={!canRespond || busy}
          onClick={() => void decide("accept")}
        >{gt`Start Team`}</Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!canRespond || busy}
          onClick={() => void decide("decline")}
        >{gt`No, do it directly`}</Button>
      </div>
    </section>
  );
}
