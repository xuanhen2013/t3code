import { TurnItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  interleaveTeamEntries,
  type TeamTimelineState,
  type TimelineEntry,
} from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { deriveMessagesTimelineRows } from "../chat/MessagesTimeline.logic";
import { environmentId, parentThreadId, teamProposal, teamSummary } from "./teamTestFixtures";

describe("interleaveTeamEntries", () => {
  it("anchors cards to projected items and falls back to time when an anchor is missing", () => {
    const fixture = makeStreamingTimelineFixture();
    const entries: TimelineEntry[] = [
      {
        id: "event-row",
        kind: "event",
        createdAt: fixture.time(10),
        projectedItem: fixture.visibleTurnItems[0]!,
      },
      {
        id: "work-row",
        kind: "work",
        createdAt: fixture.time(20),
        entry: {
          id: "work-entry",
          label: "Run",
          tone: "tool",
          createdAt: fixture.time(20),
          projectedItem: fixture.visibleTurnItems[1]!,
        },
      },
      {
        id: "message-row",
        kind: "sent-message",
        createdAt: fixture.time(30),
        runId: null,
        text: "Done",
      },
    ];
    const proposals = [
      teamProposal({
        proposalId: "anchored",
        afterTurnItemId: fixture.visibleTurnItems[0]!.item.id,
        createdAt: fixture.time(50),
      }),
      teamProposal({
        proposalId: "missing",
        afterTurnItemId: TurnItemId.make("not-loaded"),
        createdAt: fixture.time(25),
      }),
      teamProposal({ proposalId: "before", createdAt: fixture.time(5) }),
    ];
    const archivedRuns = [
      teamSummary({
        teamId: "work-anchor",
        afterTurnItemId: fixture.visibleTurnItems[1]!.item.id,
        createdAt: fixture.time(15),
      }),
      teamSummary({ teamId: "after", createdAt: fixture.time(40) }),
    ];
    const result = interleaveTeamEntries(entries, environmentId, { proposals, archivedRuns });
    expect(result.map((entry) => entry.id)).toEqual([
      "team-proposal:before",
      "event-row",
      "team-proposal:anchored",
      "work-row",
      "team-run-summary:work-anchor",
      "team-proposal:missing",
      "message-row",
      "team-run-summary:after",
    ]);
    expect(
      result
        .filter((entry) => entry.kind === "team-proposal" || entry.kind === "team-run-summary")
        .every((entry) => entry.environmentId === environmentId),
    ).toBe(true);
  });

  it("keeps older summary anchors in the timeline alongside the loaded snapshot page", () => {
    const fixture = makeStreamingTimelineFixture();
    const entries: TimelineEntry[] = [
      {
        id: "event-row",
        kind: "event",
        createdAt: fixture.time(10),
        projectedItem: fixture.visibleTurnItems[0]!,
      },
      {
        id: "work-row",
        kind: "work",
        createdAt: fixture.time(20),
        entry: {
          id: "work-entry",
          label: "Run",
          tone: "tool",
          createdAt: fixture.time(20),
          projectedItem: fixture.visibleTurnItems[1]!,
        },
      },
      {
        id: "message-row",
        kind: "sent-message",
        createdAt: fixture.time(30),
        runId: null,
        text: "Done",
      },
    ];
    const loaded = teamSummary({ teamId: "recent", createdAt: fixture.time(35) });
    const summaryAnchor = (teamId: string, second: number, afterTurnItemId: TurnItemId | null) => ({
      teamId,
      status: "completed" as const,
      createdAt: fixture.time(second),
      afterTurnItemId,
      anchorRunId: null,
    });
    const team: TeamTimelineState = {
      proposals: [],
      archivedRuns: [loaded],
      anchor: {
        parentThreadId,
        activeTeamId: null,
        hasPendingProposal: false,
        proposalAnchors: [],
        summaryAnchors: [
          summaryAnchor("recent", 35, null),
          summaryAnchor("older-work", 25, fixture.visibleTurnItems[1]!.item.id),
          summaryAnchor("older-event", 22, fixture.visibleTurnItems[0]!.item.id),
        ],
      },
    };

    const result = interleaveTeamEntries(entries, environmentId, team);
    expect(result.map((entry) => entry.id)).toEqual([
      "event-row",
      "team-run-summary:older-event",
      "work-row",
      "team-run-summary:older-work",
      "message-row",
      "team-run-summary:recent",
    ]);
    const summaries = result.filter((entry) => entry.kind === "team-run-summary");
    expect(summaries.map((entry) => [entry.environmentId, entry.summary.parentThreadId])).toEqual([
      [environmentId, parentThreadId],
      [environmentId, parentThreadId],
      [environmentId, parentThreadId],
    ]);
    expect(summaries.at(-1)?.summary).toBe(loaded);

    const rows = deriveMessagesTimelineRows({
      timelineEntries: result,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.filter((row) => row.kind === "team-run-summary")).toEqual(summaries);
  });

  it("keeps the existing array when there are no team cards and supports an empty timeline", () => {
    const entries: TimelineEntry[] = [
      {
        id: "message",
        kind: "sent-message",
        createdAt: "2026-11-01T00:00:00.000Z",
        runId: null,
        text: "Hello",
      },
    ];
    expect(interleaveTeamEntries(entries, environmentId, null)).toBe(entries);
    expect(interleaveTeamEntries(entries, environmentId, { proposals: [], archivedRuns: [] })).toBe(
      entries,
    );
    expect(
      interleaveTeamEntries([], environmentId, {
        proposals: [teamProposal()],
        archivedRuns: [],
      }).map((entry) => entry.id),
    ).toEqual(["team-proposal:proposal-1"]);
  });
});
