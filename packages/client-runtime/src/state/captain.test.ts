import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TaskLoopPhase } from "@t3tools/contracts/taskLoop";
import { expect, it } from "vite-plus/test";
import { captainCounts, captainMenuState } from "./captain.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("captain");
const source = presentThreadShell(environmentId, v2ThreadShell);
const captain = { ...source, captain: { promotedAt: source.createdAt } };

it("offers promotion only once the task loop ends and always allows stepping down", () => {
  expect(captainMenuState(source, true, null)).toBe(false);
  for (const phase of TaskLoopPhase.literals) {
    const ended = ["completed", "failed", "cancelled"].includes(phase);
    expect(captainMenuState(source, true, { phase })).toBe(ended ? false : undefined);
    expect(captainMenuState(captain, false, { phase })).toBe(true);
  }
});

it("does not count a system review as a captain request or subtract it from working threads", () => {
  const child = {
    ...v2ThreadShell,
    lineage: {
      rootThreadId: captain.id,
      parentThreadId: captain.id,
      relationshipToParent: "subagent" as const,
    },
    activityRunStatus: "running" as const,
  };
  const system = presentThreadShell(environmentId, {
    ...child,
    id: ThreadId.make("task-loop:review"),
    createdBy: "system",
  });
  const worker = presentThreadShell(environmentId, {
    ...child,
    id: ThreadId.make("worker"),
    createdBy: "agent",
  });
  expect(captainCounts({ ...captain, runningSubagentCount: 2 }, [system, worker])).toEqual({
    asks: false,
    needsYou: 1,
    working: 1,
  });
});
