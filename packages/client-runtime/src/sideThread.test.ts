import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveSideThreadOpenTarget,
  sideThreadComposer,
  sideThreadKindOf,
  sideThreadOpenIntentOf,
} from "./sideThread.ts";

const parentThreadId = ThreadId.make("parent");
const lineage = (
  overrides: Partial<{
    parentThreadId: ThreadId | null;
    relationshipToParent: "fork" | "subagent" | null;
    sideChat: boolean;
  }>,
) => ({
  lineage: {
    rootThreadId: parentThreadId,
    parentThreadId,
    relationshipToParent: null,
    forkedFrom: null,
    ...overrides,
  },
});

describe("sideThreadKindOf", () => {
  it.each([
    ["a side chat", lineage({ relationshipToParent: "fork", sideChat: true }), "side-chat"],
    ["an app subagent", { ...lineage({ relationshipToParent: "subagent" }) }, "subagent"],
    [
      "a provider's own subagent",
      { ...lineage({ relationshipToParent: "subagent" }), creationSource: "provider" as const },
      "provider-subagent",
    ],
    [
      "a system plan reviewer",
      {
        ...lineage({ relationshipToParent: "subagent" }),
        creationSource: "server" as const,
        createdBy: "system" as const,
        interactionMode: "plan" as const,
      },
      "system-subagent",
    ],
    ["a fork", lineage({ relationshipToParent: "fork" }), null],
  ])("classifies %s", (_name, thread, kind) => {
    expect(sideThreadKindOf(thread as Parameters<typeof sideThreadKindOf>[0])).toBe(kind);
  });

  it.each([
    ["system plan review", "server", "system", "plan", "read-only"],
    ["native provider subagent", "provider", "agent", "default", "read-only"],
    ["system execution", "server", "system", "default", "read-only"],
    ["agent plan", "server", "agent", "plan", "composer"],
  ] as const)(
    "uses the correct composer for a %s",
    (_name, creationSource, createdBy, interactionMode, composer) => {
      const thread = {
        ...lineage({ relationshipToParent: "subagent" }),
        creationSource,
        createdBy,
        interactionMode,
      };
      const kind = sideThreadKindOf(thread);
      expect(kind).not.toBeNull();
      expect(sideThreadComposer(kind!)).toBe(composer);
    },
  );
});

describe("resolveSideThreadOpenTarget", () => {
  it.each([
    // preference, intent, panelAvailable, target
    ["panel", "primary", true, "panel"],
    ["panel", "alternate", true, "main"],
    // The context menu names a place, whatever the preference.
    ["panel", "main", true, "main"],
    // With no panel to open in, every way of asking lands on the main view.
    ["panel", "primary", false, "main"],
  ] as const)(
    "prefers %s, asked %s, panel %s: opens in %s",
    (preference, intent, panelAvailable, target) => {
      expect(resolveSideThreadOpenTarget({ preference, intent, panelAvailable })).toBe(target);
    },
  );
});

describe("sideThreadOpenIntentOf", () => {
  const plain = { metaKey: false, ctrlKey: false, button: 0 };

  it("takes the platform's modifier and the middle button as the other place", () => {
    expect(sideThreadOpenIntentOf(plain, true)).toBe("primary");
    expect(sideThreadOpenIntentOf({ ...plain, metaKey: true }, true)).toBe("alternate");
    expect(sideThreadOpenIntentOf({ ...plain, ctrlKey: true }, false)).toBe("alternate");
    expect(sideThreadOpenIntentOf({ ...plain, button: 1 }, false)).toBe("alternate");
    // A key press has no button.
    expect(sideThreadOpenIntentOf({ metaKey: true, ctrlKey: false }, true)).toBe("alternate");
  });
});
