import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CapabilityId, WorkerProfile } from "./buildPrimitives.ts";
import { ProjectId } from "./baseSchemas.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ServerSettings,
} from "./settings.ts";

const decodeId = Schema.decodeUnknownSync(CapabilityId);
const decodeProfile = Schema.decodeUnknownSync(WorkerProfile);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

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
