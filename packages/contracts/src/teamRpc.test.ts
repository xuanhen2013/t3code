import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
} from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { isListedThreadLineage, OrchestrationV2AppThreadLineage } from "./orchestrationV2.ts";
import { TeamPendingAction } from "./team.ts";
import { TEAM_WS_METHODS, TeamCommandInput, TeamRespondInput, TeamStartInput } from "./teamRpc.ts";

const decodeCommand = Schema.decodeUnknownSync(TeamCommandInput);
const encodeCommand = Schema.encodeSync(TeamCommandInput);
const decodeStart = Schema.decodeUnknownSync(TeamStartInput);
const decodeRespond = Schema.decodeUnknownSync(TeamRespondInput);
const decodeAction = Schema.decodeUnknownSync(TeamPendingAction);
const decodeLineage = Schema.decodeUnknownSync(OrchestrationV2AppThreadLineage);
const commandInput = {
  threadId: "parent",
  teamId: "team",
  requestId: "request",
  expectedRevision: 0,
};

describe("team RPC contracts", () => {
  it("round-trips each command and rejects invalid retry and approval variants", () => {
    const commands = [
      { type: "change", text: "Update scope", intent: "update" },
      { type: "pause" },
      { type: "resume" },
      { type: "cancel", reason: "Stopped" },
      { type: "retry", target: "node", nodeId: "build" },
      { type: "retry", target: "gate", nodeId: "check" },
      { type: "retry", target: "publish" },
      { type: "resolveConflict", strategy: "manual" },
      { type: "approveAction", actionId: "action", kind: "gate_command", digest: "hash" },
      { type: "approveAction", actionId: "action", kind: "publish_checkout", digest: "hash" },
      { type: "rejectAction", actionId: "action", kind: "gate_command", reason: "No" },
      { type: "skipPublish" },
    ];
    for (const command of commands) {
      const decoded = decodeCommand({ ...commandInput, command });
      expect(decoded.command).toEqual(command);
      expect(decodeCommand(encodeCommand(decoded))).toEqual(decoded);
    }
    for (const command of [
      { type: "retry", target: "node" },
      { type: "retry", target: "unknown", nodeId: "build" },
      { type: "approveAction", actionId: "action", kind: "gate_command" },
      { type: "approveAction", actionId: "action", kind: "gate_command", digest: " " },
      { type: "approveAction", actionId: "action", kind: "other", digest: "hash" },
      { type: "change", text: "Update scope", intent: "unknown" },
    ]) {
      expect(() => decodeCommand({ ...commandInput, command })).toThrow();
    }
    expect(() =>
      decodeCommand({ ...commandInput, expectedRevision: -1, command: commands[1] }),
    ).toThrow();
  });

  it("preserves approval kinds, digests, and unwrapped gate commands", () => {
    const grants = [
      { kind: "gate_command", digest: "gate-hash" },
      { kind: "publish_checkout", digest: "publish-hash" },
    ];
    const request = { threadId: "parent", requestId: "request", grants };
    expect(decodeStart({ ...request, goal: "Ship" }).grants).toEqual(grants);
    expect(
      decodeRespond({ ...request, proposalId: "proposal", decision: "accept" }).grants,
    ).toEqual(grants);
    expect(() =>
      decodeStart({ ...request, goal: "Ship", grants: [{ kind: "gate_command" }] }),
    ).toThrow();
    expect(() =>
      decodeRespond({
        ...request,
        proposalId: "proposal",
        decision: "accept",
        grants: [{ kind: "other", digest: "hash" }],
      }),
    ).toThrow();
    const gate = {
      actionId: "action",
      kind: "gate_command",
      digest: "gate-hash",
      nodeId: "check",
      executable: "npm",
      args: ["test", "--", "path with spaces"],
      cwd: "integration",
    };
    expect(decodeAction(gate)).toEqual(gate);
    expect(() => decodeAction({ ...gate, args: undefined })).toThrow();
    expect(
      decodeAction({
        actionId: "action",
        kind: "publish_checkout",
        digest: "hash",
        dirtyParentFiles: ["file"],
      }),
    ).toMatchObject({
      kind: "publish_checkout",
      dirtyParentFiles: ["file"],
    });
  });

  it("requires orchestration and action-specific scopes for team requests", () => {
    const start = { threadId: "parent", requestId: "request", goal: "Ship" };
    const respond = {
      threadId: "parent",
      requestId: "request",
      proposalId: "proposal",
      decision: "accept",
    };
    const requests = [
      ...(
        [
          [TEAM_WS_METHODS.teamGet, { threadId: "parent" }],
          [TEAM_WS_METHODS.teamHistory, { threadId: "parent", teamId: "team" }],
          [TEAM_WS_METHODS.teamSubscribe, {}],
          [TEAM_WS_METHODS.teamReadArtifact, { teamId: "team", artifactId: "artifact" }],
        ] as const
      ).map(([method, input]) => ({
        label: method,
        method,
        input,
        expected: [AuthOrchestrationReadScope],
      })),
      ...(
        [
          [TEAM_WS_METHODS.teamStart, start],
          [TEAM_WS_METHODS.teamRespond, respond],
        ] as const
      ).map(([method, input]) => ({
        label: `${method} without grants`,
        method,
        input,
        expected: [AuthOrchestrationOperateScope],
      })),
      {
        label: "pause",
        method: TEAM_WS_METHODS.teamCommand,
        input: { ...commandInput, command: { type: "pause" } },
        expected: [AuthOrchestrationOperateScope],
      },
      ...(
        [
          ["gate_command", AuthTerminalOperateScope],
          ["publish_checkout", AuthSourceControlWriteScope],
        ] as const
      ).flatMap(([kind, actionScope]) => [
        {
          label: `start ${kind}`,
          method: TEAM_WS_METHODS.teamStart,
          input: { ...start, grants: [{ kind, digest: "hash" }] },
          expected: [AuthOrchestrationOperateScope, actionScope],
        },
        {
          label: `respond ${kind}`,
          method: TEAM_WS_METHODS.teamRespond,
          input: { ...respond, grants: [{ kind, digest: "hash" }] },
          expected: [AuthOrchestrationOperateScope, actionScope],
        },
        {
          label: `approve ${kind}`,
          method: TEAM_WS_METHODS.teamCommand,
          input: {
            ...commandInput,
            command: { type: "approveAction", actionId: "action", kind, digest: "hash" },
          },
          expected: [AuthOrchestrationOperateScope, actionScope],
        },
        {
          label: `reject ${kind}`,
          method: TEAM_WS_METHODS.teamCommand,
          input: { ...commandInput, command: { type: "rejectAction", actionId: "action", kind } },
          expected: [AuthOrchestrationOperateScope],
        },
      ]),
      {
        label: "start both grants",
        method: TEAM_WS_METHODS.teamStart,
        input: {
          ...start,
          grants: [
            { kind: "gate_command", digest: "gate-hash" },
            { kind: "publish_checkout", digest: "publish-hash" },
          ],
        },
        expected: [
          AuthOrchestrationOperateScope,
          AuthTerminalOperateScope,
          AuthSourceControlWriteScope,
        ],
      },
    ];
    expect(
      requests.map(({ label, method, input }) => [
        label,
        [...clientRpcRequiredScopes(method, input)].sort(),
      ]),
    ).toEqual(requests.map(({ label, expected }) => [label, [...expected].sort()]));
  });

  it("hides team workers while preserving legacy and ordinary thread visibility", () => {
    const base = { parentThreadId: "parent", rootThreadId: "root", relationshipToParent: null };
    expect(isListedThreadLineage(decodeLineage(base))).toBe(true);
    expect(isListedThreadLineage(decodeLineage({ ...base, teamWorker: false }))).toBe(true);
    const worker = decodeLineage({ ...base, workflowStep: true, teamWorker: true });
    expect(worker.parentThreadId).toBe("parent");
    expect(worker.relationshipToParent).toBeNull();
    expect(isListedThreadLineage(worker)).toBe(false);
    expect(isListedThreadLineage(decodeLineage({ ...base, teamWorker: true }))).toBe(false);
    expect(isListedThreadLineage(decodeLineage({ ...base, workbenchWorker: true }))).toBe(false);
    expect(isListedThreadLineage(decodeLineage({ ...base, workbenchWorker: false }))).toBe(true);
    expect(isListedThreadLineage(decodeLineage({ ...base, workflowStep: true }))).toBe(false);
  });
});
