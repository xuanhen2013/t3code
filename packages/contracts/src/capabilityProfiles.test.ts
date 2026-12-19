import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CapabilityId, CapabilityProfile } from "./capabilityProfiles.ts";
import { ProjectId } from "./baseSchemas.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

const decodeId = Schema.decodeUnknownSync(CapabilityId);
const decodeProfile = Schema.decodeUnknownSync(CapabilityProfile);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeSettings = Schema.encodeSync(ServerSettings);
const encodePatch = Schema.encodeSync(ServerSettingsPatch);

const profile = {
  primary: null,
  workspace: "shared",
  writePolicy: "allow",
  allowedPaths: [],
  tools: { browser: false, device: false, delegate: false },
};

describe("capability settings contracts", () => {
  it("defaults existing installations and optional profile fields", () => {
    expect(DEFAULT_SERVER_SETTINGS.capabilityProfiles).toEqual({});
    expect(decodeSettings({}).capabilityProfiles).toEqual({});
    const decoded = decodeProfile(profile);
    expect(decoded.fallbacks).toEqual([]);
    expect(decoded.enabled ?? true).toBe(true);
  });

  it("accepts trimmed lowercase slugs and rejects invalid IDs in records", () => {
    for (const id of ["ab", "a-b_0", "a".repeat(32)]) {
      expect(decodeId(id)).toBe(id);
    }
    expect(decodeId("  reviewer  ")).toBe("reviewer");
    for (const id of ["", "a", "a".repeat(33), "UPPER", "-bad", "has space", "a.b"]) {
      expect(() => decodeId(id)).toThrow();
      expect(() => decodeSettings({ capabilityProfiles: { [id]: profile } })).toThrow();
    }
  });

  it("round-trips sparse project overrides, resets, and unknown sibling settings", () => {
    const projectId = ProjectId.make("project-a");
    const projectOverride = {
      capabilityProfiles: { coder: null, custom: { ...profile, label: "Project" } },
      futureServerSetting: { retained: true },
    };
    const input = {
      capabilityProfiles: { coder: { ...profile, label: "Environment" } },
      projectSettingsOverrides: { [projectId]: projectOverride },
    };
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("capabilityProfiles");
    const decoded = decodeSettings(input);
    const entry = decoded.projectSettingsOverrides[projectId];
    expect(entry?.capabilityProfiles?.coder).toBeNull();
    expect(entry?.capabilityProfiles?.custom?.label).toBe("Project");
    expect(encodeSettings(decoded)).toMatchObject(input);
    expect(
      decodePatch(encodePatch({ projectSettingsOverrides: { [projectId]: entry ?? {} } }))
        .projectSettingsOverrides?.[projectId],
    ).toMatchObject(projectOverride);
  });

  it("ignores an unreadable future project profile without losing unrelated settings", () => {
    const projectId = ProjectId.make("project-future");
    const decoded = decodeSettings({
      capabilityProfiles: { coder: { ...profile, label: "Environment" } },
      projectSettingsOverrides: {
        [projectId]: {
          capabilityProfiles: { coder: { ...profile, workspace: "future-workspace" } },
          defaultAutoPull: true,
        },
      },
    });
    const entry = decoded.projectSettingsOverrides[projectId];
    expect(entry?.defaultAutoPull).toBe(true);
    expect(entry).not.toHaveProperty("capabilityProfiles");
    expect(decoded.capabilityProfiles.coder?.label).toBe("Environment");
    expect(encodeSettings(decoded).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: true,
    });
  });
});
