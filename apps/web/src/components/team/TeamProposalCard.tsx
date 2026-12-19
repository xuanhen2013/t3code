import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveEffectiveCapabilityProfiles } from "@t3tools/client-runtime/team";
import type { EnvironmentId, TeamProposal } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { UsersIcon } from "lucide-react";
import { useState } from "react";
import { newMessageId } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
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
  const [decision, setDecision] = useState<TeamProposal["status"]>("pending");
  if (config?.teamProtocolVersion === undefined) return null;
  const status = proposal.status === "pending" ? decision : proposal.status;
  if (status !== "pending")
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <UsersIcon className="size-3.5" />
        {status === "accepted"
          ? gt`Team started`
          : status === "declined"
            ? gt`Team declined`
            : gt`Proposal cancelled`}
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
    if (result._tag === "Success") setDecision(result.value.status);
    else reportTeamFailure(result, m);
    setBusy(false);
  };
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 text-sm">
      <div className="flex items-center gap-2 font-medium">
        <UsersIcon className="size-4" />
        {gt`Team proposal`}
        <span className="ms-auto text-xs text-muted-foreground">
          {gt`Estimated phases`} · {proposal.estimatedPhases}
        </span>
      </div>
      <p className="break-words whitespace-pre-wrap">{proposal.goal}</p>
      {proposal.reason ? <p className="text-muted-foreground">{proposal.reason}</p> : null}
      <div className="flex flex-wrap gap-1">
        {proposal.suggestedCapabilities.map((id) => {
          const model = profiles[id]?.resolvedModel;
          return (
            <Badge key={id} variant={model ? "secondary" : "warning"}>
              {id} · {model ? `${model.instanceId} / ${model.model}` : gt`No available model`}
            </Badge>
          );
        })}
      </div>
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
