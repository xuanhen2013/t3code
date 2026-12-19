import type { TeamProposal, TeamRpcError, TeamCommandResult, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

type Caller = { readonly threadId: ThreadId };
type Request = Caller & { readonly clientRequestId: string };
type Reply<A> = Effect.Effect<A, TeamRpcError>;

export class TeamService extends Context.Service<
  TeamService,
  {
    readonly propose: (
      input: Request &
        Pick<TeamProposal, "goal" | "reason" | "suggestedCapabilities" | "estimatedPhases">,
    ) => Reply<TeamProposal>;
    readonly read: (input: Caller) => Reply<Schema.Json>;
    readonly apply: (
      input: Request & {
        readonly operation: "plan" | "amend" | "pause" | "resume" | "cancel" | "finish";
        readonly expectedRevision: number;
        readonly json?: string | undefined;
      },
    ) => Reply<TeamCommandResult>;
  }
>()("t3/team/TeamService") {}

export const coordinatorGuide = `You coordinate an accepted Team run. Use t3_team_read and t3_team_apply. If needed, find them through your harness's tool discovery or tool_search.
Read the current revision, capabilities, ledger and graph before each edit. Use a unique clientRequestId, reusing it only for the same retry.
Plan with json {phases:[{id,title,nodes:[...]}]}. Each node has a short alphanumeric id, title and dependsOn array.
Agent nodes have kind "agent", capability, task, isolation "worktree" or "shared", optional sourceDependsOn and reads (ledger keys). Gate nodes have kind "gate", command {executable,args,cwd:"integration"} or gateId, optional onFailure {rework:[ids],maxReworks:2}.
Specify real verification gates after edits. The server runs the graph, handles approvals, integrates and publishes. Never execute gates, delegate, edit files, approve actions or publish yourself.
For a requirement change use amend with json {summary,goal?,constraints?,contracts?,facts?,dag?}. Preserve existing requirements unless changed. Report blockers to the user. When every node and verification has succeeded, call finish, then summarize the result.`;
