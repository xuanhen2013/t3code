import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CapabilityId, WorkerProfile } from "./buildPrimitives.ts";
import { ProjectId } from "./baseSchemas.ts";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
} from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS } from "./rpc.ts";
import { WorkbenchFrame, WorkbenchStartWaveInput } from "./workbenchRpc.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ServerSettings,
} from "./settings.ts";

const decodeId = Schema.decodeUnknownSync(CapabilityId);
const decodeProfile = Schema.decodeUnknownSync(WorkerProfile);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeBuildStart = Schema.decodeUnknownSync(WorkbenchStartWaveInput);
const decodeWorkbenchFrame = Schema.decodeUnknownSync(WorkbenchFrame);

const profile = {
  primary: null,
  workspace: "shared",
  writePolicy: "allow",
  allowedPaths: [],
  tools: { browser: false, device: false, delegate: false },
};

describe("worker profile contracts", () => {
  it("defaults optional profile fields and validates capability IDs", () => {
    const decoded = decodeProfile(profile);
    expect(decoded.fallbacks).toEqual([]);
    expect(decoded.enabled).toBe(true);
    for (const id of ["ab", "a-b_0", "a".repeat(32)]) expect(decodeId(id)).toBe(id);
    expect(decodeId("  reviewer  ")).toBe("reviewer");
    for (const id of ["", "a", "a".repeat(33), "UPPER", "-bad", "has space", "a.b"]) {
      expect(() => decodeId(id)).toThrow();
    }
  });

  it("keeps unrelated settings readable when old team profiles are present", () => {
    const projectId = ProjectId.make("project-a");
    const decoded = decodeSettings({
      capabilityProfiles: { coder: { ...profile, label: "Environment" } },
      projectSettingsOverrides: {
        [projectId]: {
          capabilityProfiles: { coder: { ...profile, label: "Project" } },
          defaultAutoPull: true,
        },
      },
    });
    expect(DEFAULT_SERVER_SETTINGS).not.toHaveProperty("capabilityProfiles");
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).not.toContain("capabilityProfiles");
    expect(decoded.projectSettingsOverrides[projectId]?.defaultAutoPull).toBe(true);
  });
});

describe("workbench build wire contract", () => {
  it("requires the appropriate privileges for build artifacts and approving actions", () => {
    const artifact = (kind: string) =>
      clientRpcRequiredScopes(WS_METHODS.workbenchReadArtifact, {
        threadId: "thread-a",
        artifactId: "artifact-a",
        kind,
      });
    expect(artifact("candidate_diff")).toEqual([
      AuthOrchestrationReadScope,
      AuthFilesystemReadScope,
    ]);
    expect(artifact("gate_log")).toEqual([AuthOrchestrationReadScope, AuthTerminalReadScope]);
    expect(artifact("audit")).toEqual([AuthOrchestrationReadScope]);

    const approval = (kind: string, decision: "accept" | "reject") =>
      clientRpcRequiredScopes(WS_METHODS.workbenchResolveAction, {
        threadId: "thread-a",
        requestId: "request-a",
        actionId: "action-a",
        waveId: "wave-a",
        digest: "a".repeat(64),
        kind,
        decision,
      });
    expect(approval("execute_gate", "accept")).toEqual([
      AuthOrchestrationOperateScope,
      AuthTerminalOperateScope,
    ]);
    for (const kind of ["publish_checkout", "choose_candidate"]) {
      expect(approval(kind, "accept")).toEqual([
        AuthOrchestrationOperateScope,
        AuthSourceControlWriteScope,
      ]);
      expect(approval(kind, "reject")).toEqual([AuthOrchestrationOperateScope]);
    }
    expect(approval("execute_gate", "reject")).toEqual([AuthOrchestrationOperateScope]);
  });

  it("preserves slice dependencies, worker overrides, and exact gate arguments", () => {
    const input = {
      threadId: "thread-a",
      requestId: "request-a",
      kind: "build",
      intent: "Ship the feature",
      overrides: {
        slices: [
          {
            id: "api",
            title: "Implement API",
            task: "Add the API",
            dependsOn: [],
            allowedPaths: ["apps/server/**"],
            model: { instanceId: "codex", model: "gpt-5.4" },
            skillRefs: [{ name: "review", path: "/skills/review" }],
          },
          { id: "ui", title: "Build UI", task: "Use the API", dependsOn: ["api"] },
        ],
        gate: { executable: "npm", args: ["test", "--", "a b", "--watch=false"] },
        challenge: { instanceId: "claude", model: "sonnet" },
        maxAutoFixRounds: 2,
      },
    };
    expect(decodeBuildStart(input)).toEqual(input);
    expect(() =>
      decodeBuildStart({ ...input, overrides: { ...input.overrides, maxAutoFixRounds: 3 } }),
    ).toThrow();
    expect(() =>
      decodeBuildStart({
        ...input,
        overrides: { ...input.overrides, gate: { executable: "npm\ntest", args: [] } },
      }),
    ).toThrow();
  });

  it("retains build status, artifacts, and approval identity in a subscription frame", () => {
    const model = { instanceId: "codex", model: "gpt-5.4" };
    const sha = "a".repeat(40);
    const digest = "b".repeat(64);
    const frame = {
      type: "delta",
      threadId: "thread-a",
      seq: 2,
      wave: {
        id: "wave-a",
        specId: "spec-a",
        parentThreadId: "thread-a",
        kind: "build",
        intent: "Ship the feature",
        status: "waiting",
        waitReasons: ["approval"],
        publishOutcome: "none",
        revision: 2,
        round: 1,
        budget: { maxAttempts: 8, maxRounds: 2, timeoutMs: 60000 },
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
        target: { kind: "spec" },
        artifactIds: ["gate-log", "audit"],
        build: {
          slices: [{ id: "api", title: "Implement API", dependsOn: [], model }],
          challenge: { instanceId: "claude", model: "sonnet" },
          candidates: [
            {
              id: "candidate-a",
              waveId: "wave-a",
              attemptId: "attempt-a",
              repositories: [
                {
                  repoId: "repo-a",
                  baseSha: sha,
                  sealedSha: "c".repeat(40),
                  ref: "refs/candidates/a",
                },
              ],
              patchArtifactId: "patch-a",
              diffStats: { filesChanged: 2, additions: 8, deletions: 1 },
            },
          ],
          candidateId: "candidate-a",
          gate: {
            command: { executable: "npm", args: ["test"] },
            status: "approval",
            sha,
            digest,
            artifactId: "gate-log",
            outputBytes: 13,
          },
          audit: { sha, artifactId: "audit", blocking: 1 },
          fixRound: 1,
          maxAutoFixRounds: 2,
        },
      },
      attempts: [
        {
          id: "attempt-a",
          waveId: "wave-a",
          slotId: "api",
          generation: 1,
          round: 1,
          status: "succeeded",
          readOnly: "isolated",
          stage: "slice",
          model,
          childThreadId: "thread-slice",
          candidateId: "candidate-a",
          worktreePath: "/worktrees/api",
          baseSha: sha,
        },
      ],
      actions: [{ actionId: "approve-gate", kind: "execute_gate", waveId: "wave-a", digest }],
    };
    expect(decodeWorkbenchFrame(frame)).toEqual(frame);
  });
});
