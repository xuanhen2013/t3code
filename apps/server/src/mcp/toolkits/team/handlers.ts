import { OrchestratorMcpFailure, type TeamRpcError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TeamService from "../../../team/TeamService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TeamToolkit } from "./tools.ts";

const caller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadScope(
    yield* McpInvocationContext.McpInvocationContext,
    "Teams",
  );
  return { threadId: scope.thread.threadId, team: yield* TeamService.TeamService };
});
const failed = (error: TeamRpcError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

export const layer = McpToolAccess.toLayer(TeamToolkit, {
  t3_team_propose: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, team } = yield* caller;
      return yield* team.propose({ ...input, threadId }).pipe(Effect.mapError(failed));
    }),
  ),
  t3_team_apply: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, team } = yield* caller;
      return yield* team.apply({ ...input, threadId }).pipe(Effect.mapError(failed));
    }),
  ),
  t3_team_read: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { threadId, team } = yield* caller;
      return yield* team.read({ threadId }).pipe(Effect.mapError(failed));
    }),
  ),
});
